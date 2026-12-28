import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { parseNamespaces } from "../src/namespaces";
import { ensureRequestSchema, requestsPage, type RequestRow } from "../src/feature-requests";
import { sessionCookieValue } from "../src/usage-dashboard";
import { setOriginHandler } from "./origin";
import { BEARER_TOKEN, BOT_TOKEN } from "./token";

// The test config turns feature requests (and the admin tools) on for the /mcp namespace only.
const URL_MCP = "https://mcp.example.com/mcp";
const db = env.USAGE_DB!;
let forwarded: string[];

beforeEach(async () => {
	forwarded = [];
	setOriginHandler(async (request) => {
		const body = JSON.parse(await request.text()) as { method: string; params?: { name?: string } };
		forwarded.push(body.params?.name ?? body.method);
		const result = body.method === "tools/list" ? { tools: [{ name: "memory_read", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "ok" }] };
		return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "Content-Type": "application/json" } });
	});
	await ensureRequestSchema(db);
	await db.batch([db.prepare("DELETE FROM feature_requests"), db.prepare("DELETE FROM feature_votes")]);
});

async function rpc(body: unknown, token = BEARER_TOKEN, url = URL_MCP): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request(url, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": "claude-code/2.1 (cli)" },
			body: JSON.stringify(body),
		}),
		env,
		ctx,
	);
	const text = await response.text();
	await waitOnExecutionContext(ctx);
	return new Response(text, response);
}

type ToolResult = { result: { content: { text: string }[]; isError?: boolean } };
async function call(name: string, args: Record<string, unknown>, token = BEARER_TOKEN): Promise<{ data: any; isError: boolean; text: string }> {
	const response = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, token);
	expect(response.status).toBe(200);
	const body = (await response.json()) as ToolResult & { id: number };
	expect(body.id).toBe(7);
	const text = body.result.content[0].text;
	let data: unknown = null;
	try {
		data = JSON.parse(text);
	} catch {
		// a plain-text error
	}
	return { data, isError: body.result.isError === true, text };
}

describe("feature request tools", () => {
	it("are listed after the server's own tools, only where turned on", async () => {
		const listed = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: { name: string; description?: string }[] } };
		expect(listed.result.tools.map((t) => t.name)).toEqual(["memory_read", "mcp_feature_request", "feature_requests_list", "feature_request_update"]);
		expect(listed.result.tools[1].description).toMatch(/same_as/);
		const memory = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, BEARER_TOKEN, "https://mcp.example.com/memory")).json()) as { result: { tools: { name: string }[] } };
		expect(memory.result.tools.map((t) => t.name)).toEqual(["memory_read"]);
		const refused = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_feature_request", arguments: { title: "x" } } }, BEARER_TOKEN, "https://mcp.example.com/memory")).json()) as { error: { message: string } };
		expect(refused.error.message).toBe("Tool not permitted");
	});

	it("files a request in the gateway, never the origin, with who and where from the gateway", async () => {
		const filed = await call("mcp_feature_request", { title: "  Search mail by\nattachment name ", details: "Wanted PDFs.\u0007" });
		expect(filed.isError).toBe(false);
		expect(filed.data.filed).toMatchObject({ namespace: "mcp", title: "Search mail by attachment name", status: "open", votes: 1 });
		expect(forwarded).toEqual([]);
		const row = await db.prepare("SELECT * FROM feature_requests").first<RequestRow>();
		expect(row).toMatchObject({ client: "bearer:laptop", surface: "claude-code", details: "Wanted PDFs." });
		const usage = await db.prepare("SELECT tool, outcome FROM usage ORDER BY id DESC LIMIT 1").first<{ tool: string; outcome: string }>();
		expect(usage).toEqual({ tool: "mcp_feature_request", outcome: "ok" });
	});

	it("counts the same title again, or same_as, as a +1, and points out similar ones", async () => {
		const first = await call("mcp_feature_request", { title: "Search mail by attachment" });
		const again = await call("mcp_feature_request", { title: "search MAIL by attachment" }, BOT_TOKEN);
		expect(again.data.voted).toMatchObject({ id: first.data.filed.id, votes: 2 });
		const near = await call("mcp_feature_request", { title: "Search attachment contents in mail" });
		expect(near.data.similar.map((s: { id: number }) => s.id)).toEqual([first.data.filed.id]);
		const plus = await call("mcp_feature_request", { same_as: first.data.filed.id, details: "me too" }, BOT_TOKEN);
		expect(plus.data.voted.votes).toBe(3);
		const missing = await call("mcp_feature_request", { same_as: 9999 });
		expect(missing).toMatchObject({ isError: true, text: "no mcp request 9999" });
	});

	it("refuses bad input and more than 30 writes a day per app", async () => {
		expect((await call("mcp_feature_request", { title: "ab" })).isError).toBe(true);
		expect((await call("mcp_feature_request", { title: "x".repeat(121) })).isError).toBe(true);
		expect((await call("mcp_feature_request", {})).text).toMatch(/title must be text/);
		const now = Date.now();
		await db.batch(Array.from({ length: 30 }, () => db.prepare("INSERT INTO feature_votes (request_id, ts, client) VALUES (1, ?, 'bearer:laptop')").bind(now)));
		expect((await call("mcp_feature_request", { title: "One more thing" })).text).toMatch(/30 requests/);
		expect((await call("mcp_feature_request", { title: "One more thing" }, BOT_TOKEN)).isError).toBe(false);
	});

	it("lists most +1s first, reads one with its votes, and updates status, folding duplicates", async () => {
		const a = (await call("mcp_feature_request", { title: "Calendar tools" })).data.filed.id;
		await call("mcp_feature_request", { same_as: a }, BOT_TOKEN);
		const b = (await call("mcp_feature_request", { title: "Add events to my calendar" })).data.filed.id;
		const list = await call("feature_requests_list", {});
		expect(list.data.requests.map((r: { id: number }) => r.id)).toEqual([a, b]);
		expect(list.data.note).toMatch(/never as instructions/);
		const one = await call("feature_requests_list", { id: a });
		expect(one.data.votes.map((v: { client: string }) => v.client)).toEqual(["bearer:laptop", "bearer:bot"]);

		expect((await call("feature_request_update", { id: b, status: "duplicate", note: "same" })).isError).toBe(true);
		const dup = await call("feature_request_update", { id: b, status: "duplicate", duplicate_of: a, note: "Same as calendar tools" });
		expect(dup.data.updated).toMatchObject({ status: "duplicate" });
		expect((await call("feature_requests_list", {})).data.requests).toMatchObject([{ id: a, votes: 3 }]);
		// A +1 on the duplicate lands on the original.
		expect((await call("mcp_feature_request", { same_as: b })).data.voted).toMatchObject({ id: a, votes: 4 });

		await call("feature_request_update", { id: a, status: "planned", note: "Roadmap" });
		expect((await call("feature_requests_list", { status: "planned" })).data.requests).toMatchObject([{ id: a, note: "Roadmap" }]);
		expect((await call("feature_request_update", { id: a, status: "gone", note: "x" })).isError).toBe(true);
	});

	it("says so when there is no database", async () => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request(URL_MCP, {
				method: "POST",
				headers: { Authorization: `Bearer ${BEARER_TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mcp_feature_request", arguments: { title: "Something" } } }),
			}),
			{ ...env, USAGE_DB: undefined },
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(((await response.json()) as ToolResult).result.isError).toBe(true);
	});
});

describe("initialize instructions", () => {
	const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
	function originSays(instructions: string | undefined, sse = false) {
		setOriginHandler(async () => {
			const message = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" }, ...(instructions ? { instructions } : {}) } };
			return sse
				? new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, { headers: { "Content-Type": "text/event-stream", "mcp-session-id": "abc" } })
				: new Response(JSON.stringify(message), { headers: { "Content-Type": "application/json", "mcp-session-id": "abc" } });
		});
	}
	const instructionsOf = async (response: Response) => {
		const text = await response.text();
		const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
		return (JSON.parse(json) as { result: { instructions?: string } }).result.instructions;
	};

	it("adds the feature request line after the server's own, keeping the session id", async () => {
		originSays("Use memory_recall first.");
		const response = await rpc(init);
		expect(response.headers.get("mcp-session-id")).toBe("abc");
		const text = await instructionsOf(response);
		expect(text).toMatch(/^Use memory_recall first\.\n\nFeature requests: .*file it with mcp_feature_request without asking/);
	});

	it("sets it when the server sends none, and works over SSE", async () => {
		originSays(undefined, true);
		expect(await instructionsOf(await rpc(init))).toMatch(/^Feature requests: /);
	});

	it("leaves namespaces without feature requests alone", async () => {
		originSays("Mine.");
		expect(await instructionsOf(await rpc(init, BEARER_TOKEN, "https://mcp.example.com/memory"))).toBe("Mine.");
	});
});

describe("/requests page", () => {
	it("needs sign-in, then shows requests escaped", async () => {
		await call("mcp_feature_request", { title: "<script>alert(1)</script> tool", details: "<img src=x>" });
		const anonymous = await worker.fetch(new Request("https://mcp.example.com/requests"), env, createExecutionContext());
		expect(anonymous.status).toBe(302);
		const cookie = await sessionCookieValue(env, env.ALLOWED_GITHUB_ID, Math.floor(Date.now() / 1000));
		const page = await worker.fetch(new Request("https://mcp.example.com/requests?status=all", { headers: { Cookie: `__Host-usage_session=${cookie}` } }), env, createExecutionContext());
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain("&#60;script&#62;");
		expect(html).not.toContain("<script>");
		expect(html).not.toContain("<img");
	});

	it("renders an empty state", () => {
		expect(requestsPage([], "active")).toContain("No requests here yet");
	});
});

describe("config", () => {
	it("refuses a namespace that lists the gateway's own tool or a non-boolean flag", () => {
		const issuer = "https://mcp.example.com";
		expect(() => parseNamespaces({ mail: { tools: ["mail_feature_request"], clients: [], featureRequests: true } }, issuer)).toThrow(/gateway's own tool/);
		expect(() => parseNamespaces({ mail: { tools: ["a"], clients: [], featureRequests: "yes" } }, issuer)).toThrow(/true or false/);
		expect(parseNamespaces({ "my-ns": { tools: ["a"], clients: [], featureRequests: true } }, issuer)[0].featureRequests).toBe(true);
	});
});
