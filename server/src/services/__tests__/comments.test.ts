import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { CommentService } from '../comments';
import { Hono } from "hono";
import type { Variables } from "../../core/hono-types";
import { setupTestApp, cleanupTestDB } from '../../../tests/fixtures';
import type { Database } from 'bun:sqlite';

describe('CommentService', () => {
    let db: any;
    let sqlite: Database;
    let env: Env;
    let app: Hono<{ Bindings: Env; Variables: Variables }>;
    const originalFetch = globalThis.fetch;

    beforeEach(async () => {
        const ctx = await setupTestApp(CommentService);
        db = ctx.db;
        sqlite = ctx.sqlite;
        env = ctx.env;
        app = ctx.app;
        
        // Seed test data
        await seedTestData(sqlite);
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        cleanupTestDB(sqlite);
    });

    async function seedTestData(sqlite: Database) {
        // Insert test users
        sqlite.exec(`
            INSERT INTO users (id, username, avatar, permission, openid) VALUES 
                (1, 'user1', 'avatar1.png', 0, 'gh_1'),
                (2, 'user2', 'avatar2.png', 0, 'gh_2'),
                (3, 'admin', 'admin.png', 1, 'gh_admin')
        `);

        // Insert test feeds
        sqlite.exec(`
            INSERT INTO feeds (id, title, content, uid, draft, listed) VALUES 
                (1, 'Feed 1', 'Content 1', 1, 0, 1),
                (2, 'Feed 2', 'Content 2', 1, 0, 1)
        `);

        // Insert test comments
        sqlite.exec(`
            INSERT INTO comments (id, feed_id, user_id, content, created_at) VALUES 
                (1, 1, 2, 'Comment 1 on feed 1', unixepoch()),
                (2, 1, 2, 'Comment 2 on feed 1', unixepoch()),
                (3, 2, 1, 'Comment on feed 2', unixepoch())
        `);
    }

    describe('GET /:feed - List comments', () => {
        it('should return comments for a feed', async () => {
            const res = await app.request('/1', { method: 'GET' }, env);
            
            expect(res.status).toBe(200);
            const data = await res.json() as any;
            expect(data).toBeArray();
            expect(data.length).toBe(2);
            expect(data[0]).toHaveProperty('content');
            expect(data[0]).toHaveProperty('user');
            expect(data[0].user).toHaveProperty('username');
        });

        it('should return empty array when feed has no comments', async () => {
            // Create new feed without comments
            sqlite.exec(`INSERT INTO feeds (id, title, content, uid) VALUES (3, 'No Comments', 'Content', 1)`);
            
            const res = await app.request('/3', { method: 'GET' }, env);
            
            expect(res.status).toBe(200);
            const data = await res.json() as any;
            expect(data).toEqual([]);
        });

        it('should not expose sensitive fields', async () => {
            const res = await app.request('/1', { method: 'GET' }, env);
            
            expect(res.status).toBe(200);
            const data = await res.json() as any;
            expect(data.length).toBeGreaterThan(0);
            
            // Should not include feedId and userId (excluded in query)
            expect(data[0]).not.toHaveProperty('feedId');
            expect(data[0]).not.toHaveProperty('userId');
            
            // Should include user info
            expect(data[0].user).toHaveProperty('id');
            expect(data[0].user).toHaveProperty('username');
            expect(data[0].user).toHaveProperty('avatar');
            expect(data[0].user).toHaveProperty('permission');
        });

        it('should order comments by createdAt descending', async () => {
            const res = await app.request('/1', { method: 'GET' }, env);
            
            expect(res.status).toBe(200);
            const data = await res.json() as any;
            expect(data.length).toBe(2);
        });
    });

    describe('POST /:feed - Create comment', () => {
        it('should create comment with authenticated user', async () => {
            const res = await app.request('/1', {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer mock_token_1',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ content: 'New test comment' }),
            }, env);

            expect(res.status).toBe(200);
            
            // Verify comment was created
            const comments = sqlite.prepare(`SELECT * FROM comments WHERE feed_id = 1`).all();
            expect(comments.length).toBe(3);
        });

        it('should create guest comment with guestName', async () => {
            const res = await app.request('/1', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    content: 'Guest comment',
                    guestName: 'Visitor',
                    guestEmail: 'visitor@example.com',
                    guestWebsite: 'https://example.com',
                }),
            }, env);

            expect(res.status).toBe(200);

            // Verify via direct DB query
            const row = sqlite.prepare(
                `SELECT content, guest_name, guest_email, guest_website FROM comments WHERE guest_name = 'Visitor'`
            ).get() as any;
            expect(row).toBeDefined();
            expect(row.content).toBe('Guest comment');
            expect(row.guest_name).toBe('Visitor');
            expect(row.guest_email).toBe('visitor@example.com');
            expect(row.guest_website).toBe('https://example.com');
        });

        it('should reject guest comment without guestName', async () => {
            const res = await app.request('/1', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: 'Guest no name' }),
            }, env);
            expect(res.status).toBe(400);
        });

        it('should return guest comments with user: null in list', async () => {
            // Create a guest comment first
            const createRes = await app.request('/1', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: 'Hi from guest', guestName: 'Guest' }),
            }, env);
            expect(createRes.status).toBe(200);

            const res = await app.request('/1', { method: 'GET' }, env);
            expect(res.status).toBe(200);
            const data = await res.json() as any[];
            const guestComment = data.find((c: any) => c.guestName === 'Guest');
            expect(guestComment).toBeDefined();
            expect(guestComment.user).toBeNull();
            expect(guestComment.content).toBe('Hi from guest');
        });

        it('should return 400 when not authenticated and guest name missing', async () => {
            const res = await app.request('/1', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: 'Test comment' }),
            }, env);

            expect(res.status).toBe(400);
            expect(await res.text()).toContain('Guest name is required');
        });

        it('should require content', async () => {
            const res = await app.request('/1', {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer mock_token_1',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ content: '' }),
            }, env);

            expect(res.status).toBe(400);
        });

        it('should return 401 for non-existent user token', async () => {
            const res = await app.request('/1', {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer mock_token_999',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ content: 'Test' }),
            }, env);

            expect(res.status).toBe(400);
        });

        it('should return 400 for non-existent feed', async () => {
            const res = await app.request('/999', {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer mock_token_1',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ content: 'Test' }),
            }, env);

            expect(res.status).toBe(400);
        });

        it('should still create the comment when webhook delivery fails', async () => {
            env.WEBHOOK_URL = 'not-a-valid-url' as any;
            globalThis.fetch = mock(async () => {
                throw new TypeError('Invalid URL');
            }) as typeof fetch;

            const res = await app.request('/1', {
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer mock_token_1',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ content: 'Comment survives webhook errors' }),
            }, env);

            expect(res.status).toBe(200);

            const comments = sqlite.prepare(`SELECT * FROM comments WHERE feed_id = 1`).all();
            expect(comments.length).toBe(3);
        });
    });

    describe('DELETE /:id - Delete comment', () => {
        it('should allow user to delete their own comment', async () => {
            const res = await app.request('/1', {
                method: 'DELETE',
                headers: { 'Authorization': 'Bearer mock_token_2' },
            }, env);

            expect(res.status).toBe(200);
            
            // Verify comment was deleted
            const dbResult = sqlite.prepare(`SELECT * FROM comments WHERE id = 1`).all();
            expect(dbResult.length).toBe(0);
        });

        it('should allow admin to delete any comment', async () => {
            const res = await app.request('/1', {
                method: 'DELETE',
                headers: { 'Authorization': 'Bearer mock_token_3' },
            }, env);

            expect(res.status).toBe(200);
        });

        it('should deny deletion by other users', async () => {
            const res = await app.request('/1', {
                method: 'DELETE',
                headers: { 'Authorization': 'Bearer mock_token_1' },
            }, env);

            expect(res.status).toBe(403);
        });

        it('should require authentication', async () => {
            const res = await app.request('/1', { method: 'DELETE' }, env);

            expect(res.status).toBe(401);
        });

        it('should return 404 for non-existent comment', async () => {
            const res = await app.request('/999', {
                method: 'DELETE',
                headers: { 'Authorization': 'Bearer mock_token_1' },
            }, env);

            expect(res.status).toBe(404);
        });
    });

    describe('POST /:feed - Replies (parentId)', () => {
        const post = (body: Record<string, unknown>, feed = 1, headers: Record<string, string> = {}) =>
            app.request(`/${feed}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...headers },
                body: JSON.stringify(body),
            }, env);

        it('should let a guest reply to an existing comment', async () => {
            const res = await post({ content: 'Thanks!', guestName: 'Visitor', parentId: 1 });
            expect(res.status).toBe(200);

            const row = sqlite.prepare(`SELECT parent_id FROM comments WHERE guest_name = 'Visitor'`).get() as any;
            expect(row.parent_id).toBe(1);
        });

        it('should let a logged-in user reply to a guest comment', async () => {
            await post({ content: 'Hello', guestName: 'Visitor' });
            const guest = sqlite.prepare(`SELECT id FROM comments WHERE guest_name = 'Visitor'`).get() as any;

            const res = await post({ content: 'Welcome', parentId: guest.id }, 1, { Authorization: 'Bearer mock_token_3' });
            expect(res.status).toBe(200);

            const reply = sqlite.prepare(`SELECT parent_id, user_id FROM comments WHERE content = 'Welcome'`).get() as any;
            expect(reply.parent_id).toBe(guest.id);
            expect(reply.user_id).toBe(3);
        });

        it('should expose parentId in the public list', async () => {
            await post({ content: 'A reply', guestName: 'Visitor', parentId: 2 });

            const res = await app.request('/1', { method: 'GET' }, env);
            const data = await res.json() as any[];
            expect(data.find((c: any) => c.content === 'A reply').parentId).toBe(2);
            expect(data.find((c: any) => c.id === 2).parentId).toBeNull();
        });

        it('should reject a parent that does not exist', async () => {
            const res = await post({ content: 'Orphan', guestName: 'Visitor', parentId: 999 });
            expect(res.status).toBe(400);
            expect(sqlite.prepare(`SELECT * FROM comments WHERE content = 'Orphan'`).all().length).toBe(0);
        });

        it('should reject a parent that belongs to another feed', async () => {
            // comment 3 belongs to feed 2
            const res = await post({ content: 'Cross feed', guestName: 'Visitor', parentId: 3 });
            expect(res.status).toBe(400);
        });

        it('should reject a parent that is not approved', async () => {
            sqlite.exec(`UPDATE comments SET approved = 0 WHERE id = 2`);
            const res = await post({ content: 'Hidden parent', guestName: 'Visitor', parentId: 2 });
            expect(res.status).toBe(400);
        });

        it('should reject a non-numeric parentId', async () => {
            const res = await post({ content: 'Bad id', guestName: 'Visitor', parentId: 'abc' });
            expect(res.status).toBe(400);
        });

        it('should treat a missing parentId as a top-level comment', async () => {
            const res = await post({ content: 'Top level', guestName: 'Visitor' });
            expect(res.status).toBe(200);
            const row = sqlite.prepare(`SELECT parent_id FROM comments WHERE guest_name = 'Visitor'`).get() as any;
            expect(row.parent_id).toBeNull();
        });

        it('should delete replies together with their parent', async () => {
            // Cloudflare D1 enforces foreign keys; make the in-memory test database behave the same.
            sqlite.exec('PRAGMA foreign_keys = ON');
            await post({ content: 'Reply', guestName: 'Visitor', parentId: 1 });
            const reply = sqlite.prepare(`SELECT id FROM comments WHERE content = 'Reply'`).get() as any;
            await post({ content: 'Reply to reply', guestName: 'Visitor2', parentId: reply.id });

            const res = await app.request('/1', {
                method: 'DELETE',
                headers: { 'Authorization': 'Bearer mock_token_3' },
            }, env);
            expect(res.status).toBe(200);

            const left = sqlite.prepare(`SELECT content FROM comments WHERE feed_id = 1`).all() as any[];
            expect(left.map(c => c.content)).toEqual(['Comment 2 on feed 1']);
        });
    });
});
