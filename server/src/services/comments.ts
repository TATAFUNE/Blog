import { Hono } from "hono";
import type { AppContext } from "../core/hono-types";
import { and, desc, eq, sql } from "drizzle-orm";
import { comments, feeds, users } from "../db/schema";
import { profileAsync } from "../core/server-timing";
import { notify } from "../utils/webhook";
import { resolveWebhookConfig } from "./config-helpers";
import { buildReplyMail, escapeHTML, isValidEmail, resolveMailConfig, sendMail, unsubscribeSignature, verifyUnsubscribe } from "../utils/mail";

// 同一个邮箱一小时内最多收到的回复提醒数，防止有人刻意用别人的邮箱刷屏
const REPLY_MAIL_LIMIT_PER_HOUR = 5;

type CommentRow = typeof comments.$inferSelect;

/** 有人回复了留下邮箱的游客评论时，给对方发一封提醒邮件。任何失败都只记日志，不影响评论本身。 */
async function notifyReplyByMail(c: AppContext, input: {
    parent?: CommentRow;
    feedId: number;
    feedTitle: string | null;
    replierName: string;
    replierEmail?: string;
    content: string;
}) {
    try {
        const { parent } = input;
        const to = parent?.guestEmail?.trim();
        if (!parent || !isValidEmail(to)) return;
        // 回复自己的评论不提醒
        if (input.replierEmail?.trim().toLowerCase() === to.toLowerCase()) return;

        const env = c.get('env');
        const config = resolveMailConfig(env);
        const secret = (env as unknown as Record<string, string | undefined>).JWT_SECRET;
        if (!config || !secret) return;

        const db = c.get('db');
        const rows = await db.all(sql`
            SELECT COUNT(*) AS n FROM comments r JOIN comments p ON r.parent_id = p.id
            WHERE lower(p.guest_email) = ${to.toLowerCase()} AND r.created_at >= unixepoch() - 3600
        `) as { n: number }[];
        if ((rows[0]?.n ?? 0) > REPLY_MAIL_LIMIT_PER_HOUR) return;

        const origin = new URL(c.req.url).origin;
        const unsubscribeUrl = `${origin}/api/comment/unsubscribe?email=${encodeURIComponent(to)}&sig=${await unsubscribeSignature(secret, to)}`;
        const mail = buildReplyMail({
            siteName: (env as unknown as Record<string, string | undefined>).NAME || "Rin",
            postTitle: input.feedTitle || "",
            postUrl: `${origin}/feed/${input.feedId}`,
            parentName: parent.guestName || "你",
            parentContent: parent.content,
            replierName: input.replierName,
            replyContent: input.content,
            unsubscribeUrl,
        });
        const sending = sendMail(config, {
            to,
            ...mail,
            headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        }).catch((error) => console.error("Failed to send reply email", error));
        // 线上放到后台发送，不拖慢评论接口；没有执行上下文（比如测试）时直接等待
        try {
            c.executionCtx.waitUntil(sending);
        } catch {
            await sending;
        }
    } catch (error) {
        console.error("Failed to prepare reply email", error);
    }
}

const unsubscribePage = (message: string, form?: string) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>评论提醒</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;max-width:420px;margin:15vh auto;padding:0 24px;text-align:center;line-height:1.7"><p>${escapeHTML(message)}</p>${form ?? ""}</body></html>`;

export function CommentService(): Hono {
    const app = new Hono();

    // 邮件里的退订链接。必须放在 /:feed 之前，否则 "unsubscribe" 会被当成文章 id。
    // GET 只显示确认按钮（避免邮箱安全扫描器预取链接时误退订），POST 才真正执行；
    // 邮件头里的 List-Unsubscribe-Post 一键退订也走 POST。
    app.on(['GET', 'POST'], '/unsubscribe', async (c: AppContext) => {
        const email = (c.req.query('email') || '').trim();
        const signature = c.req.query('sig') || '';
        const secret = (c.get('env') as unknown as Record<string, string | undefined>).JWT_SECRET;
        if (!email || !signature || !secret || !(await verifyUnsubscribe(secret, email, signature))) {
            return c.html(unsubscribePage('退订链接无效。'), 403);
        }
        if (c.req.method === 'GET') {
            return c.html(unsubscribePage(
                `不再向 ${email} 发送评论回复提醒？`,
                '<form method="post"><button style="margin-top:12px;padding:10px 24px;border:0;border-radius:999px;background:#171717;color:#fff;font-size:15px;cursor:pointer">确认退订</button></form>',
            ));
        }
        // 清空这个邮箱在所有评论里的记录，之后不会再收到提醒
        await c.get('db').update(comments).set({ guestEmail: "" }).where(sql`lower(${comments.guestEmail}) = ${email.toLowerCase()}`);
        return c.html(unsubscribePage('已退订，之后不会再收到该邮箱的评论回复提醒。'));
    });

    app.get('/:feed', async (c: AppContext) => {
        const db = c.get('db');
        const feedId = parseInt(c.req.param('feed'));
        
        const comment_list = await profileAsync(c, 'comment_list_db', () => db.query.comments.findMany({
            where: eq(comments.feedId, feedId),
            columns: { feedId: false, userId: false },
            with: {
                user: {
                    columns: { id: true, username: true, avatar: true, permission: true }
                }
            },
            orderBy: [desc(comments.createdAt)]
        }));
        
        // 将结果统一为前端兼容格式：登录用户用 user 字段，游客用 guestName 等
        const result = comment_list.map((c: any) => {
            if (c.user) {
                // 登录用户的评论
                return c;
            }
            // 游客评论：去掉空的 user 字段，保留 guestName 等
            const { user, ...rest } = c;
            return {
                ...rest,
                user: null,
                guestName: rest.guestName || "",
                guestEmail: rest.guestEmail || "",
                guestWebsite: rest.guestWebsite || "",
            };
        });
        
        return c.json(result);
    });

    app.post('/:feed', async (c: AppContext) => {
        const db = c.get('db');
        const env = c.get('env');
        const serverConfig = c.get('serverConfig');
        const uid = c.get('uid');
        const feedId = parseInt(c.req.param('feed'));
        const body = await profileAsync(c, 'comment_create_parse', () => c.req.json());
        const { content, guestName, guestEmail, guestWebsite } = body;
        const parentId = body.parentId ? Number(body.parentId) : null;
        
        if (!content) {
            return c.text('Content is required', 400);
        }
        
        const exist = await profileAsync(c, 'comment_create_feed', () => db.query.feeds.findFirst({ where: eq(feeds.id, feedId) }));
        if (!exist) {
            return c.text('Feed not found', 400);
        }

        // 回复：父评论必须存在、属于同一篇文章并且已通过审核
        let parent: CommentRow | undefined;
        if (parentId !== null) {
            if (!Number.isInteger(parentId)) {
                return c.text('Invalid parent comment', 400);
            }
            parent = await profileAsync(c, 'comment_create_parent', () => db.query.comments.findFirst({
                where: and(eq(comments.id, parentId), eq(comments.feedId, feedId), eq(comments.approved, 1)),
            }));
            if (!parent) {
                return c.text('Parent comment not found', 400);
            }
        }

        // 登录用户评论
        if (uid) {
            const user = await profileAsync(c, 'comment_create_user', () => db.query.users.findFirst({ where: eq(users.id, uid) }));
            if (!user) {
                return c.text('User not found', 400);
            }

            await db.insert(comments).values({
                feedId,
                userId: uid,
                parentId,
                content
            });

            const { webhookUrl, webhookMethod, webhookContentType, webhookHeaders, webhookBodyTemplate } =
                await profileAsync(c, 'comment_create_webhook_config', () => resolveWebhookConfig(serverConfig, env));
            const frontendUrl = new URL(c.req.url).origin;
            try {
                await profileAsync(c, 'comment_create_notify', () => notify(
                    webhookUrl || "",
                    {
                        event: "comment.created",
                        message: `${frontendUrl}/feed/${feedId}\n${user.username} 评论了: ${exist.title}\n${content}`,
                        title: exist.title || "",
                        url: `${frontendUrl}/feed/${feedId}`,
                        username: user.username,
                        content,
                    },
                    {
                        method: webhookMethod,
                        contentType: webhookContentType,
                        headers: webhookHeaders,
                        bodyTemplate: webhookBodyTemplate,
                    },
                ));
            } catch (error) {
                console.error("Failed to send comment webhook", error);
            }
            await notifyReplyByMail(c, { parent, feedId, feedTitle: exist.title, replierName: user.username, content });
            return c.text('OK');
        }

        // 游客评论
        if (!guestName || !guestName.trim()) {
            return c.text('Guest name is required', 400);
        }

        await db.insert(comments).values({
            feedId,
            userId: null,
            parentId,
            content,
            guestName: guestName.trim(),
            guestEmail: guestEmail?.trim() || "",
            guestWebsite: guestWebsite?.trim() || "",
            approved: 1,
        });

        const { webhookUrl, webhookMethod, webhookContentType, webhookHeaders, webhookBodyTemplate } =
            await profileAsync(c, 'comment_create_webhook_config', () => resolveWebhookConfig(serverConfig, env));
        const frontendUrl = new URL(c.req.url).origin;
        try {
            await profileAsync(c, 'comment_create_notify', () => notify(
                webhookUrl || "",
                {
                    event: "comment.created",
                    message: `${frontendUrl}/feed/${feedId}\n游客 ${guestName} 评论了: ${exist.title}\n${content}`,
                    title: exist.title || "",
                    url: `${frontendUrl}/feed/${feedId}`,
                    username: guestName,
                    content,
                },
                {
                    method: webhookMethod,
                    contentType: webhookContentType,
                    headers: webhookHeaders,
                    bodyTemplate: webhookBodyTemplate,
                },
            ));
        } catch (error) {
            console.error("Failed to send comment webhook", error);
        }
        await notifyReplyByMail(c, {
            parent, feedId, feedTitle: exist.title, replierName: guestName.trim(), replierEmail: guestEmail, content,
        });
        return c.text('OK');
    });

    app.delete('/:id', async (c: AppContext) => {
        const db = c.get('db');
        const uid = c.get('uid');
        const admin = c.get('admin');
        
        if (uid === undefined) {
            return c.text('Unauthorized', 401);
        }
        
        const id_num = parseInt(c.req.param('id'));
        const comment = await profileAsync(c, 'comment_delete_lookup', () => db.query.comments.findFirst({ where: eq(comments.id, id_num) }));
        
        if (!comment) {
            return c.text('Not found', 404);
        }
        
        // 管理员可删任意评论；普通用户只能删自己的
        if (admin) {
            await db.delete(comments).where(eq(comments.id, id_num));
            return c.text('OK');
        }
        
        if (comment.userId !== uid) {
            return c.text('Permission denied', 403);
        }
        
        await db.delete(comments).where(eq(comments.id, id_num));
        return c.text('OK');
    });

    return app;
}