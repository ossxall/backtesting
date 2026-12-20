import type { WorkspaceDraft, WorkspaceFileId } from "@/services/workspace";

export type AgentUiPreset = "yes_no";
export type AgentTargetFile = "indicators.ts" | "strategy.ts";

export type AgentProposal = {
  proposal_id: string;
  proposal_sha256: string;
  base_revision: string;
  summary: string;
  diff: string;
  files: Array<{
    path: "indicators.ts" | "strategy.ts";
    base_sha256: string;
    monaco_version: number;
    edits: Array<{
      range: {
        startLineNumber: number;
        startColumn: number;
        endLineNumber: number;
        endColumn: number;
      };
      expected_text: string;
      replacement_text: string;
    }>;
  }>;
};

export type AgentOperationResult = {
  kind: "message" | "proposal" | "playback";
  message: string;
  ui_preset?: AgentUiPreset;
  target_file?: AgentTargetFile;
  proposal?: AgentProposal;
  generated_code?: string;
  base_content?: string;
  request_text?: string;
  playback?: {
    action: "prev" | "next" | "play" | "pause" | "speed" | "batch";
    success: boolean;
    speed?: number;
    batch_size?: number;
    message?: string;
  };
};

export type AgentOperationStatus = {
  protocol_version: "1";
  operation_id: string;
  status:
    | "queued"
    | "running"
    | "awaiting_user"
    | "completed"
    | "failed"
    | "cancelled"
    | "expired";
  stage: string;
  progress: number;
  deadline: string;
  result?: AgentOperationResult;
  error?: { code: string; message: string; retryable: boolean };
};

export type AgentChatMessage = {
  id: string;
  role: "user" | "assistant";
  parts: { type: "text"; text: string }[];
  operationId?: string;
  uiPreset?: AgentUiPreset;
  targetFile?: AgentTargetFile;
  proposal?: AgentProposal;
  proposalState?: "pending" | "approved" | "rejected" | "stale";
  requestText?: string;
  generatedCode?: string;
  baseContent?: string;
};

type StoredAgentMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  operation_id?: string;
  ui_preset?: AgentUiPreset;
  target_file?: AgentTargetFile;
  proposal?: AgentProposal;
  proposal_state?: "pending" | "approved" | "rejected";
  request_text?: string;
  generated_code?: string;
  base_content?: string;
};

const SESSION_ID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

let agentSessionId: string | null = null;
let pendingSessionCreation: Promise<string> | null = null;

export async function createAgentSession(): Promise<void> {
  agentSessionId = await requestNewAgentSession();
}

export async function loadCurrentAgentSession(): Promise<{
  sessionId: string | null;
  messages: AgentChatMessage[];
}> {
  const response = await requestAgentJson<{
    protocol_version: string;
    session_id: string | null;
    messages: StoredAgentMessage[];
  }>("/agent/v1/sessions/current");
  if (
    response.protocol_version !== "1" ||
    (response.session_id !== null && !SESSION_ID_PATTERN.test(response.session_id)) ||
    !Array.isArray(response.messages) ||
    response.messages.some(
      (message) =>
        !isRecord(message) ||
        typeof message.id !== "string" ||
        (message.role !== "user" && message.role !== "assistant") ||
        typeof message.text !== "string" ||
        (message.operation_id !== undefined &&
          typeof message.operation_id !== "string") ||
        (message.ui_preset !== undefined && message.ui_preset !== "yes_no") ||
        (message.target_file !== undefined &&
          message.target_file !== "indicators.ts" &&
          message.target_file !== "strategy.ts") ||
        (message.proposal !== undefined && !isAgentProposal(message.proposal)) ||
        (message.proposal_state !== undefined &&
          message.proposal_state !== "pending" &&
          message.proposal_state !== "approved" &&
          message.proposal_state !== "rejected") ||
        (message.generated_code !== undefined &&
          typeof message.generated_code !== "string") ||
        (message.base_content !== undefined &&
          typeof message.base_content !== "string") ||
        (message.request_text !== undefined &&
          typeof message.request_text !== "string"),
    )
  ) {
    throw new Error("The agent returned an invalid chat session.");
  }
  agentSessionId = response.session_id;
  return {
    sessionId: response.session_id,
    messages: response.messages.map((message, index) => ({
      id: message.id,
      role: message.role,
      parts: [{ type: "text" as const, text: message.text }],
      ...(message.operation_id ? { operationId: message.operation_id } : {}),
      ...(index === response.messages.length - 1 &&
      message.ui_preset === "yes_no"
        ? { uiPreset: message.ui_preset }
        : {}),
      ...(message.target_file ? { targetFile: message.target_file } : {}),
      ...(message.proposal ? { proposal: message.proposal } : {}),
      ...(message.proposal_state
        ? { proposalState: message.proposal_state }
        : {}),
      ...(message.generated_code !== undefined
        ? { generatedCode: message.generated_code }
        : {}),
      ...(message.base_content !== undefined
        ? { baseContent: message.base_content }
        : {}),
      ...(message.request_text !== undefined
        ? { requestText: message.request_text }
        : {}),
    })),
  };
}

async function ensureAgentSession(): Promise<string> {
  if (agentSessionId) return agentSessionId;
  if (!pendingSessionCreation) {
    pendingSessionCreation = (async () => {
      const current = await loadCurrentAgentSession();
      return current.sessionId ?? requestNewAgentSession();
    })();
  }
  try {
    agentSessionId = await pendingSessionCreation;
    return agentSessionId;
  } finally {
    pendingSessionCreation = null;
  }
}

async function requestNewAgentSession(): Promise<string> {
  const response = await requestAgentJson<{ protocol_version: string; session_id: string }>(
    "/agent/v1/sessions",
    { method: "POST" },
  );
  if (
    response.protocol_version !== "1" ||
    !SESSION_ID_PATTERN.test(response.session_id)
  ) {
    throw new Error("The agent returned an invalid session.");
  }
  return response.session_id;
}

export async function createAgentOperation(
  message: string,
  locale: string,
  draft: WorkspaceDraft,
  editorFiles: Array<{
    id: WorkspaceFileId;
    content: string;
    monacoVersion: number;
  }>,
  revisionCandidate?: string,
): Promise<{ operation_id: string }> {
  const sessionId = await ensureAgentSession();
  const snapshot = {
    workspace_revision: draft.workspace_revision,
    files: await Promise.all(editorFiles.map(async (file) => ({
      path: file.id === "indicators" ? "indicators.ts" : "strategy.ts",
      content: file.content,
      sha256: await sha256(file.content),
      monaco_version: file.monacoVersion,
      dirty: file.content !== draft[file.id],
    }))),
  };
  return requestAgentJson("/agent/v1/operations", {
    method: "POST",
    body: JSON.stringify({
      protocol_version: "1",
      session_id: sessionId,
      request_id: crypto.randomUUID(),
      locale,
      message,
      editor_snapshot: snapshot,
      ...(revisionCandidate !== undefined
        ? { revision_candidate: revisionCandidate }
        : {}),
    }),
  });
}

export async function getAgentOperation(
  operationId: string,
): Promise<AgentOperationStatus> {
  return requestAgentJson(`/agent/v1/operations/${encodeURIComponent(operationId)}`);
}

export async function cancelAgentOperation(operationId: string): Promise<void> {
  await requestAgentJson(`/agent/v1/operations/${encodeURIComponent(operationId)}/cancel`, {
    method: "POST",
  });
}

export async function submitAgentApproval(
  operationId: string,
  proposal: AgentProposal,
  decision: "approve" | "reject",
  action: "editor.apply" | "backtest.activate" = "editor.apply",
): Promise<void> {
  await requestAgentJson(
    `/agent/v1/operations/${encodeURIComponent(operationId)}/approval`,
    {
      method: "POST",
      body: JSON.stringify({
        protocol_version: "1",
        decision,
        action,
        proposal_id: proposal.proposal_id,
        proposal_sha256: proposal.proposal_sha256,
        base_revision: proposal.base_revision,
      }),
    },
  );
}

export async function verifyProposalHash(proposal: AgentProposal): Promise<boolean> {
  const { proposal_sha256: expected, ...withoutHash } = proposal;
  return (await sha256(canonicalJson(withoutHash))) === expected;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function requestAgentJson<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      signal: init.signal ?? AbortSignal.timeout(35_000),
    });
  } catch {
    throw new Error("The local agent is unavailable. Check that the agent service is running.");
  }
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      isRecord(value) && isRecord(value.error) && typeof value.error.message === "string"
        ? value.error.message
        : "The agent request failed.";
    throw new Error(error);
  }
  return value as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAgentProposal(value: unknown): value is AgentProposal {
  if (!isRecord(value)) return false;
  return (
    typeof value.proposal_id === "string" &&
    typeof value.proposal_sha256 === "string" &&
    typeof value.base_revision === "string" &&
    typeof value.summary === "string" &&
    typeof value.diff === "string" &&
    Array.isArray(value.files) &&
    value.files.every(
      (file) =>
        isRecord(file) &&
        (file.path === "indicators.ts" || file.path === "strategy.ts") &&
        typeof file.base_sha256 === "string" &&
        Number.isInteger(file.monaco_version) &&
        Array.isArray(file.edits) &&
        file.edits.every(
          (edit) =>
            isRecord(edit) &&
            isRecord(edit.range) &&
            Number.isInteger(edit.range.startLineNumber) &&
            Number.isInteger(edit.range.startColumn) &&
            Number.isInteger(edit.range.endLineNumber) &&
            Number.isInteger(edit.range.endColumn) &&
            typeof edit.expected_text === "string" &&
            typeof edit.replacement_text === "string",
        ),
    )
  );
}
