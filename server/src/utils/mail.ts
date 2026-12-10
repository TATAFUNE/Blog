// 发信（Resend）与评论回复提醒邮件。
//
// 发信只经过 sendMail 这一个函数，想换成别的邮件服务（Brevo、SendGrid、Mailgun……）
// 只需要改这里。API 密钥放在环境变量 RESEND_API_KEY（密钥），发件人放在 MAIL_FROM。

export type MailConfig = { apiKey: string; from: string };

export type MailMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
};

/** 未配置 RESEND_API_KEY 或 MAIL_FROM 时返回 null，调用方应直接跳过发信。 */
export function resolveMailConfig(env: Env): MailConfig | null {
  const values = env as unknown as Record<string, string | undefined>;
  const apiKey = values.RESEND_API_KEY?.trim();
  const from = values.MAIL_FROM?.trim();
  return apiKey && from ? { apiKey, from } : null;
}

export function isValidEmail(value: string | null | undefined): value is string {
  return !!value && value.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(value);
}

export function escapeHTML(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

export async function sendMail(config: MailConfig, message: MailMessage): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: config.from,
      to: [message.to],
      subject: message.subject,
      html: message.html,
      text: message.text,
      ...(message.headers ? { headers: message.headers } : {}),
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw new Error(`Mail provider responded ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`);
  }
}

// ---- 退订链接签名 ------------------------------------------------------------------
// 退订链接里带邮箱和 HMAC 签名，只有服务端能生成，别人无法伪造去退订任意邮箱。
// 密钥复用 JWT_SECRET，消息加了固定前缀，和登录令牌的签名互不通用。

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function unsubscribeSignature(secret: string, email: string): Promise<string> {
  return hmacHex(secret, `comment-unsubscribe:${email.trim().toLowerCase()}`);
}

export async function verifyUnsubscribe(secret: string, email: string, signature: string): Promise<boolean> {
  const expected = await unsubscribeSignature(secret, email);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let index = 0; index < expected.length; index += 1) diff |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  return diff === 0;
}

// ---- 邮件内容 ----------------------------------------------------------------------

const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, length)}…` : value);

export function buildReplyMail(input: {
  siteName: string;
  postTitle: string;
  postUrl: string;
  parentName: string;
  parentContent: string;
  replierName: string;
  replyContent: string;
  unsubscribeUrl: string;
}): { subject: string; html: string; text: string } {
  const reply = clip(input.replyContent.trim(), 500);
  const original = clip(input.parentContent.trim(), 200);
  const title = input.postTitle || "未命名文章";
  const subject = `你在《${clip(title, 40)}》的评论有了新回复`;

  const text = [
    `${input.parentName}，你好：`,
    "",
    `${input.replierName} 回复了你在《${title}》下的评论：`,
    "",
    `你的评论：${original}`,
    "",
    `${input.replierName} 的回复：${reply}`,
    "",
    `查看全文：${input.postUrl}`,
    "",
    `—— ${input.siteName}`,
    `如果这不是你本人发的评论，或不想再收到提醒，请退订：${input.unsubscribeUrl}`,
  ].join("\n");

  const quote = (body: string) => `<blockquote style="margin:8px 0 16px;padding:8px 14px;border-left:3px solid #d4d4d4;color:#525252;white-space:pre-wrap;word-break:break-word">${escapeHTML(body)}</blockquote>`;
  const html = `<!doctype html><html lang="zh-CN"><body style="margin:0;padding:24px;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;line-height:1.6;color:#171717">
<div style="max-width:560px;margin:0 auto;padding:24px;background:#ffffff;border-radius:12px">
<p style="margin:0 0 12px">${escapeHTML(input.parentName)}，你好：</p>
<p style="margin:0 0 4px"><strong>${escapeHTML(input.replierName)}</strong> 回复了你在《${escapeHTML(title)}》下的评论：</p>
<p style="margin:12px 0 0;font-size:13px;color:#737373">你的评论</p>${quote(original)}
<p style="margin:0;font-size:13px;color:#737373">${escapeHTML(input.replierName)} 的回复</p>${quote(reply)}
<p style="margin:20px 0"><a href="${escapeHTML(input.postUrl)}" style="display:inline-block;padding:10px 20px;background:#171717;color:#ffffff;text-decoration:none;border-radius:999px">查看全文</a></p>
<hr style="border:none;border-top:1px solid #e5e5e5;margin:24px 0 12px">
<p style="margin:0;font-size:12px;color:#a3a3a3">来自 ${escapeHTML(input.siteName)}。如果这不是你本人发的评论，或不想再收到提醒，可以<a href="${escapeHTML(input.unsubscribeUrl)}" style="color:#737373">退订</a>。</p>
</div></body></html>`;

  return { subject, html, text };
}
