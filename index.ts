import type {
	ExtensionAPI,
	ExtensionContext,
	MessageStartEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";

const TELEGRAM_TOKEN = process.env.PI_NOTIFY_TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.PI_NOTIFY_TELEGRAM_CHAT_ID;
const WEBHOOK_URL = process.env.PI_NOTIFY_WEBHOOK_URL;
const PROJECT_IDENTIFIER = process.env.PI_NOTIFY_PROJECT_IDENTIFIER?.trim() || undefined;

const TELEGRAM_URL = TELEGRAM_TOKEN
	? `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`
	: undefined;
const ASK_USER_TOOL_NAME = "ask_user";

interface AskOption {
	title?: unknown;
	label?: unknown;
	text?: unknown;
	value?: unknown;
	name?: unknown;
	option?: unknown;
	description?: unknown;
}

interface AskQuestion {
	question?: unknown;
	context?: unknown;
	options?: unknown;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
	return value !== null && typeof value === "object" ? value as UnknownRecord : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function formatOptions(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.map((item) => {
		if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
			return `- ${String(item)}`;
		}
		const option = asRecord(item) as AskOption | undefined;
		if (!option) return undefined;
		const title = [option.title, option.label, option.text, option.value, option.name, option.option]
			.map(nonEmptyString)
			.find(Boolean);
		if (!title) return undefined;
		const description = nonEmptyString(option.description);
		return `- ${title}${description ? ` — ${description}` : ""}`;
	}).filter((line): line is string => Boolean(line));
}

function formatQuestion(question: AskQuestion, index?: number): string[] {
	const questionText = nonEmptyString(question.question) ?? "<question unavailable>";
	const lines = [`${index === undefined ? "Question" : `${index + 1}.`} ${questionText}`];
	const context = nonEmptyString(question.context);
	if (context) lines.push(`Context: ${context}`);
	const options = formatOptions(question.options);
	if (options.length > 0) lines.push("Options:", ...options);
	return lines;
}

function formatAskUserNotification(value: unknown): string {
	const args = asRecord(value);
	if (!args) return "Pi is waiting for your input via ask_user.";

	if (Array.isArray(args.questions)) {
		const questions = args.questions.map((item) => asRecord(item) as AskQuestion | undefined);
		const heading = nonEmptyString(args.question);
		return [
			heading,
			`Pi is waiting for answers to ${questions.length} question(s):`,
			...questions.flatMap((question, index) =>
				question ? formatQuestion(question, index) : [`${index + 1}. <question unavailable>`],
			),
		].filter((line): line is string => Boolean(line)).join("\n");
	}

	return formatQuestion(args as AskQuestion).join("\n");
}

function messageText(value: unknown): string {
	const message = asRecord(value);
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => nonEmptyString(asRecord(part)?.text))
		.filter((text): text is string => Boolean(text))
		.join("\n");
}

function isSubagentCompletionNotice(message: unknown): boolean {
	const record = asRecord(message);
	return record?.customType === "subagent-notify"
		|| /<pi_subagents_notice\b[^>]*type=["']subagent-notify["']/.test(messageText(message));
}

function collectRunIds(value: unknown, ids: Set<string>): void {
	const record = asRecord(value);
	if (!record) return;
	for (const key of ["asyncId", "runId", "workflowRunId"]) {
		const id = nonEmptyString(record[key]);
		if (id) ids.add(id);
	}
	for (const key of ["runs", "childRuns"]) {
		if (Array.isArray(record[key])) {
			for (const item of record[key] as unknown[]) collectRunIds(item, ids);
		}
	}
}

function completedRunIdsFromNotice(message: unknown): Set<string> {
	const record = asRecord(message);
	const ids = new Set<string>();
	collectRunIds(record?.details, ids);
	return ids;
}

function buildSessionContext(sessionManager: ExtensionContext["sessionManager"], eventAborted: boolean) {
	const sessionId = sessionManager.getSessionId();
	const sessionName = sessionManager.getSessionName() ?? "(unnamed)";
	const cwd = sessionManager.getCwd();
	const branchLength = sessionManager.getBranch().length;
	return { sessionId, sessionName, cwd, branchLength, eventAborted };
}

async function sendTelegramMessage(text: string) {
	if (!TELEGRAM_URL || !TELEGRAM_CHAT_ID) return;

	const response = await fetch(TELEGRAM_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			chat_id: TELEGRAM_CHAT_ID,
			text,
			disable_web_page_preview: true,
		}),
	});
	if (!response.ok) throw new Error(`Telegram notification failed (${response.status})`);
}

async function sendWebhook(payload: Record<string, unknown>) {
	if (!WEBHOOK_URL) return;

	const response = await fetch(WEBHOOK_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	});
	if (!response.ok) throw new Error(`Webhook notification failed (${response.status})`);
}

function composeNotificationPayload(ctx: ExtensionContext, body: string, eventAborted: boolean) {
	const sessionContext = buildSessionContext(ctx.sessionManager, eventAborted);
	const sessionName = PROJECT_IDENTIFIER ?? sessionContext.sessionName;
	const text = `Session: ${sessionName} (${sessionContext.sessionId})\nCWD: ${sessionContext.cwd}\nBranch length: ${sessionContext.branchLength}\n\n${body}`;
	return { text, sessionContext };
}

function isSubagentContext(ctx: ExtensionContext): boolean {
	// Background pi-subagents runners set this for their child-host process. Foreground
	// child sessions are hosted in-process, where pi-subagents marks their prompt.
	if (process.env.PI_SUBAGENT_CHILD === "1") return true;
	return /<active_agent(?:\s|>)/.test(ctx.getSystemPrompt());
}

async function sendNotification(
	ctx: ExtensionContext,
	body: string,
	eventAborted = false,
	extra: Record<string, unknown> = {},
) {
	const { text, sessionContext } = composeNotificationPayload(ctx, body, eventAborted);
	const results = await Promise.allSettled([
		sendTelegramMessage(text),
		sendWebhook({
			...sessionContext,
			...(PROJECT_IDENTIFIER ? { projectIdentifier: PROJECT_IDENTIFIER } : {}),
			message: text,
			timestamp: new Date().toISOString(),
			...extra,
		}),
	]);
	for (const result of results) {
		if (result.status === "rejected") console.error("[telegram-notify] Notification failed:", result.reason);
	}
}

export default function telegramNotify(pi: ExtensionAPI) {
	// Notifications are opt-in and are not persisted across reloads or sessions.
	let notificationsEnabled = false;
	const activeBackgroundRuns = new Set<string>();
	const pendingAskUserNotifications = new Set<string>();

	pi.registerCommand("notify", {
		description: "Enable or disable Telegram and webhook notifications for this session",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase() || "status";
			if (action === "on" || action === "enable") {
				notificationsEnabled = true;
				ctx.ui.notify("Telegram/webhook notifications enabled for this session.", "info");
				return;
			}
			if (action === "off" || action === "disable") {
				notificationsEnabled = false;
				ctx.ui.notify("Telegram/webhook notifications disabled for this session.", "info");
				return;
			}
			if (action === "status") {
				ctx.ui.notify(`Telegram/webhook notifications are ${notificationsEnabled ? "enabled" : "disabled"} for this session.`, "info");
				return;
			}
			ctx.ui.notify("Usage: /notify [on|off|status]", "warning");
		},
	});

	pi.on("message_start", (event: MessageStartEvent) => {
		if (isSubagentCompletionNotice(event.message)) {
			for (const runId of completedRunIdsFromNotice(event.message)) activeBackgroundRuns.delete(runId);
		}
	});

	pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
		if (event.toolName !== "subagent" || event.result?.isError) return;
		const details = asRecord(event.result?.details);
		const asyncId = nonEmptyString(details?.asyncId);
		if (asyncId) activeBackgroundRuns.add(asyncId);
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!notificationsEnabled || event.aborted || isSubagentContext(ctx)) return;
		if (activeBackgroundRuns.size > 0) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
		await sendNotification(ctx, "Pi is ready for more input", event.aborted);
	});

	// The ask_user tool emits its first partial result only for some prompt modes
	// (for example, option-based prompts). Listen for the call itself so every
	// ask_user invocation, including freeform/dialog prompts, notifies promptly.
	pi.on("tool_execution_start", async (event: ToolExecutionStartEvent, ctx) => {
		if (!notificationsEnabled || event.toolName !== ASK_USER_TOOL_NAME || pendingAskUserNotifications.has(event.toolCallId)) return;
		pendingAskUserNotifications.add(event.toolCallId);
		await sendNotification(
			ctx,
			`Pi is waiting for your input via ask_user:\n${formatAskUserNotification(event.args)}`,
			false,
			{ notificationType: "ask_user", toolCallId: event.toolCallId },
		);
	});

	pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
		if (event.toolName === ASK_USER_TOOL_NAME) {
			pendingAskUserNotifications.delete(event.toolCallId);
		}
	});
}
