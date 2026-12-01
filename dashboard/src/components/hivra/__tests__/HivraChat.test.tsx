/** @jest-environment jsdom */
import { TextDecoder, TextEncoder } from "util";

// jsdom doesn't ship TextDecoder/TextEncoder; HivraChat's NDJSON stream reader
// constructs one per turn.
Object.assign(globalThis, {
  TextDecoder: (globalThis as { TextDecoder?: unknown }).TextDecoder ?? TextDecoder,
  TextEncoder: (globalThis as { TextEncoder?: unknown }).TextEncoder ?? TextEncoder,
});

import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import posthog from "posthog-js";

import { CHAT_MARKDOWN_COMPONENTS, HivraChat } from "../HivraChat";
import { EFFORT_POLL_MS } from "../chat/useBoxChatControls";
import { AgentChatListSlotContext } from "../agent-shell/AgentChatListSlot";
import { getBoxChatMeta, getBoxModel, getBoxRestrict, listBoxChatRuns, listBoxSessions, readBoxSession, setBoxModel, setBoxRestrict, stampAgentFirstUsage, updateAgentRuntime, AgentActionError, stopBoxChatRun, uploadBoxFile, wakeAgent } from "@/lib/hivra/agent-api";
import { startAgentWelcomeRun } from "@/lib/hivra/agent-welcome";
import { inspectChatReadiness } from "@/lib/hivra/chat-readiness";
import { createChatWakeReadiness } from "@/lib/hivra/chat-wake-readiness";
import { useChatReadiness } from "../useChatReadiness";
import { clientLog } from "@/lib/client/logger";
import { captureClient } from "@/lib/telemetry/posthog-client";

let mockComposerInput: ((event: React.FormEvent<HTMLTextAreaElement>) => void) | undefined;
jest.mock("../chat/ChatComposer", () => {
  const actual: typeof import("../chat/ChatComposer") = jest.requireActual("../chat/ChatComposer");
  return {
    ...actual,
    ChatComposer: (props: React.ComponentProps<typeof actual.ChatComposer>) => {
      mockComposerInput = props.onInput;
      return <actual.ChatComposer {...props} />;
    },
  };
});

jest.mock("@/lib/telemetry/posthog-client", () => ({
  captureClient: jest.fn(),
}));

jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    capture: jest.fn(),
  },
}));

jest.mock("react-markdown", () => ({
  __esModule: true,
  // An image in the text renders through components.img, as react-markdown renders it, so a test sees
  // what a reply would show. With no override the plain <img> appears, and the image guard fails.
  default: ({ children, components }: { children?: React.ReactNode; components?: Record<string, React.ElementType> }) => {
    const text = typeof children === "string" ? children : "";
    const image = /!\[([^\]]*)\]\(([^)\s]+)\)/.exec(text);
    if (!image) return <>{children}</>;
    const Img = components?.img ?? "img";
    return (
      <>
        {text.slice(0, image.index)}
        <Img src={image[2]} alt={image[1]} />
      </>
    );
  },
}));

jest.mock("remark-gfm", () => ({
  __esModule: true,
  default: jest.fn(),
}));

// CodeBlock pulls react-syntax-highlighter (ESM) which jest can't parse — and
// its rendering isn't what this suite exercises.
jest.mock("@/components/hivra/chat/CodeBlock", () => ({
  CodeBlock: ({ value }: { value: string }) => <pre>{value}</pre>,
}));

jest.mock("@/lib/hivra/agent-api", () => ({
  listBoxSessions: jest.fn(),
  readBoxSession: jest.fn(),
  stampAgentFirstUsage: jest.fn(),
  uploadBoxFile: jest.fn(),
  listBoxChatRuns: jest.fn(),
  stopBoxChatRun: jest.fn(),
  getBoxChatMeta: jest.fn(),
  getBoxModel: jest.fn(),
  setBoxModel: jest.fn(),
  getBoxRestrict: jest.fn(),
  setBoxRestrict: jest.fn(),
  updateAgentRuntime: jest.fn(),
  wakeAgent: jest.fn(),
  AgentActionError: jest.requireActual("@/lib/hivra/agent-api").AgentActionError,
  boxChatRunEventsUrl: (boxUrl: string, runId: string) => `${boxUrl}/api/chat/runs/${runId}/events`,
}));

jest.mock("@/lib/hivra/chat-readiness", () => ({ inspectChatReadiness: jest.fn() }));

jest.mock("@/lib/hivra/agent-welcome", () => ({
  startAgentWelcomeRun: jest.fn(),
  isHiddenWelcomeTitle: jest.requireActual("@/lib/hivra/agent-welcome").isHiddenWelcomeTitle,
}));

jest.mock("@/lib/client/logger", () => ({
  clientLog: {
    warn: jest.fn(),
  },
}));

const COARSE_POINTER = "(hover: none) and (pointer: coarse)";
const PHONE_WIDTH = "(max-width: 767px)";

// jsdom has no matchMedia; install one that matches the given queries.
function mockMatchMedia(matching: string[]) {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: matching.includes(query),
    media: query,
    onchange: null,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

function eventChunk(...events: unknown[]) {
  return { done: false, value: new TextEncoder().encode(events.map((event) => JSON.stringify(event)).join("\n") + "\n") };
}

const WELCOME_TEXT = "Atlas here, ready to grow the SaaS.";
const HIDDEN_WELCOME_TITLE = "This is a hidden Hivra first-contact setup message.";

// The first-contact turn as a computer on the detached-run runtime streams it.
// The text goes out as a Claude text delta and as a plain `_text` line, so one
// fixture reads the same through the claude and the generic parsers.
function welcomeResponse(text = WELCOME_TEXT, events: unknown[] = []) {
  const read = jest.fn()
    .mockResolvedValueOnce(eventChunk(
      { type: "_run", runId: "welcome", detached: true },
      ...events,
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } },
      { type: "_text", text },
      { type: "_done", code: 0 },
    ))
    .mockResolvedValue({ done: true, value: undefined });
  return { ok: true, status: 200, body: { getReader: () => ({ read }) } };
}

describe("HivraChat", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
    (listBoxSessions as jest.Mock).mockResolvedValue([]);
    (readBoxSession as jest.Mock).mockResolvedValue([]);
    (stampAgentFirstUsage as jest.Mock).mockResolvedValue(undefined);
    (listBoxChatRuns as jest.Mock).mockResolvedValue(null);
    (stopBoxChatRun as jest.Mock).mockResolvedValue(true);
    // An older computer: no effort levels, and no model or access setting to change from the chat.
    (getBoxChatMeta as jest.Mock).mockResolvedValue(null);
    (getBoxModel as jest.Mock).mockResolvedValue({ model: null, error: "HTTP 404" });
    (getBoxRestrict as jest.Mock).mockResolvedValue({ restrict: "", error: "HTTP 404" });
    (setBoxModel as jest.Mock).mockResolvedValue({ ok: true, error: null });
    (setBoxRestrict as jest.Mock).mockResolvedValue({ ok: true, error: null });
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve(welcomeResponse()));
  });

  it("starts an empty regular chat with the personalized assistant first message", async () => {
    render(
      <HivraChat
        boxUrl="https://box.example.com"
        storageKey="agent-1"
        token="box-token"
        agentName="Atlas"
        agentKind="claude"
        goal="grow"
        context="I run a B2B SaaS for dentists."
      />,
    );

    expect(await screen.findByText("Atlas here, ready to grow the SaaS.")).toBeInTheDocument();
    // The footer hint and the words on the send button are gone: the composer is one line and icon buttons.
    expect(screen.queryByText(/Runs the official agent CLI on this computer/)).not.toBeInTheDocument();
    expect(screen.queryByText(/on your own login/)).not.toBeInTheDocument();
    const sendButton = screen.getByRole("button", { name: "Send message" });
    expect(sendButton).toBeInTheDocument();
    expect(sendButton).not.toHaveTextContent(/send/i);

    expect(screen.queryByText(/hidden Hivra first-contact/i)).not.toBeInTheDocument();
    expect(startAgentWelcomeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        boxUrl: "https://box.example.com",
        token: "box-token",
        agentName: "Atlas",
        goal: "grow",
        context: "I run a B2B SaaS for dentists.",
        channel: "chat",
      }),
    );
  });

  it("threads the captured first task into the auto-welcome turn ('do, don't show')", async () => {
    render(
      <HivraChat
        boxUrl="https://box.example.com"
        storageKey="agent-task-1"
        token="box-token"
        agentName="Scout"
        agentKind="claude"
        goal="research"
        firstTask="Research the 3 best CRMs for a dental practice"
      />,
    );

    await screen.findByText("Atlas here, ready to grow the SaaS.");
    expect(startAgentWelcomeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        firstTask: "Research the 3 best CRMs for a dental practice",
        channel: "chat",
      }),
    );
  });

  it("does not send a duplicate welcome when the box already has chat history", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValueOnce([
      { id: "remote-1", title: "Existing session", updatedAt: Date.now() },
    ]);

    render(
      <HivraChat
        boxUrl="https://box.example.com"
        storageKey="agent-2"
        token="box-token"
        agentName="Atlas"
        agentKind="claude"
        goal="grow"
      />,
    );

    await waitFor(() => {
      expect(listBoxSessions).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(startAgentWelcomeRun).not.toHaveBeenCalled();
    });
  });

  // ── agent_first_message_sent — Hivra-lane funnel activation event ────────

  function mockChatFetchOk() {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: jest.fn().mockResolvedValue({ done: true, value: undefined }),
        }),
      },
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  async function sendMessage(text: string) {
    const textarea = await screen.findByPlaceholderText("Message Atlas");
    fireEvent.change(textarea, { target: { value: text } });
    fireEvent.click(screen.getByLabelText("Send message"));
  }

  function firstMessageCaptures() {
    return (posthog.capture as jest.Mock).mock.calls.filter(
      ([event]) => event === "agent_first_message_sent"
    );
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function streamChunk(text: string) {
    return new TextEncoder().encode(`${JSON.stringify({ type: "_text", text })}\n`);
  }

  function chatResponse(read: jest.Mock) {
    return {
      ok: true,
      status: 200,
      body: { getReader: () => ({ read }) },
    };
  }

  it("captures agent_first_message_sent once per box on the first successful send", async () => {
    const fetchMock = mockChatFetchOk();

    render(
      <HivraChat
        boxUrl="https://box.example.com"
        storageKey="agent-3"
        token="box-token"
        agentName="Atlas"
        agentKind="claude"
      />,
    );

    // Wait for the auto-welcome turn to finish so the input is usable.
    await screen.findByText("Atlas here, ready to grow the SaaS.");

    await sendMessage("hello agent");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    await waitFor(() => expect(firstMessageCaptures()).toHaveLength(1));
    expect(firstMessageCaptures()[0][1]).toEqual({
      box_id: "agent-3",
      agent_kind: "claude",
      lane: "hivra",
      $insert_id: "agent_first_message_sent_agent-3",
    });
    expect(
      window.localStorage.getItem("hermes:first_message_sent:agent-3")
    ).toBe("1");
    expect(stampAgentFirstUsage).toHaveBeenCalledWith("agent-3");

    // Second send on the same box must NOT re-capture. Wait for the turn to
    // finish (the Stop button reverts to Send message once busy clears).
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    await sendMessage("second message");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(firstMessageCaptures()).toHaveLength(1);
    expect(stampAgentFirstUsage).toHaveBeenCalledTimes(1);
  });

  it("does not capture when the box POST fails", async () => {
    let resolveResponse!: (response: {
      ok: boolean;
      status: number;
      body: null;
    }) => void;
    const fetchMock = jest.fn(() => new Promise((resolve) => {
      resolveResponse = resolve;
    }));
    global.fetch = fetchMock as unknown as typeof fetch;

    render(
      <HivraChat
        boxUrl="https://box.example.com"
        storageKey="agent-4"
        token="box-token"
        agentName="Atlas"
        agentKind="claude"
      />,
    );

    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("hello agent");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    await act(async () => {
      resolveResponse({
        ok: false,
        status: 502,
        body: null,
      });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getByText(/hit an error \(HTTP 502\)/)).toBeInTheDocument()
    );
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    expect(firstMessageCaptures()).toHaveLength(0);
    expect(stampAgentFirstUsage).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem("hermes:first_message_sent:agent-4")
    ).toBeNull();
  });

  it("parses an unterminated final NDJSON event split inside a multibyte character", async () => {
    const finalText = "Final café ☕";
    const encoded = new TextEncoder().encode(
      JSON.stringify({ type: "_text", text: finalText }),
    );
    const multibyteStart = encoded.indexOf(0xe2);
    expect(multibyteStart).toBeGreaterThan(0);
    const splitAt = multibyteStart + 1;
    const read = jest
      .fn()
      .mockResolvedValueOnce({
        done: false,
        value: encoded.slice(0, splitAt),
      })
      .mockResolvedValueOnce({
        done: false,
        value: encoded.slice(splitAt),
      })
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest
      .fn()
      .mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;

    render(
      <HivraChat
        boxUrl="https://box.example.com"
        storageKey="agent-final-ndjson"
        agentName="Atlas"
        agentKind="generic"
      />,
    );

    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("show the final event");

    expect(await screen.findByText(finalText)).toBeInTheDocument();
    expect(screen.queryByText(/�/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("aborts agent A exactly once and ignores its late stream before agent B responds", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "existing", title: "Existing session", updatedAt: Date.now() },
    ]);

    const lateAgentARead = deferred<{ done: boolean; value?: Uint8Array }>();
    const readAgentA = jest
      .fn()
      .mockImplementationOnce(() => lateAgentARead.promise)
      .mockResolvedValueOnce({ done: true, value: undefined });
    const readAgentB = jest
      .fn()
      .mockResolvedValueOnce({ done: false, value: streamChunk("Agent B response") })
      .mockResolvedValueOnce({ done: true, value: undefined });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(chatResponse(readAgentA))
      .mockResolvedValueOnce(chatResponse(readAgentB));
    global.fetch = fetchMock as unknown as typeof fetch;

    const { rerender } = render(
      <HivraChat
        boxUrl="https://agent-a.example.com"
        storageKey="x-agent-a"
        agentName="Agent A"
        agentKind="generic"
      />,
    );

    const agentAInput = await screen.findByPlaceholderText("Message Agent A");
    fireEvent.change(agentAInput, { target: { value: "message for A" } });
    fireEvent.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(readAgentA).toHaveBeenCalledTimes(1));

    const agentASignal = (fetchMock.mock.calls[0][1] as RequestInit).signal as AbortSignal;
    const onAgentAAbort = jest.fn();
    agentASignal.addEventListener("abort", onAgentAAbort);

    rerender(
      <HivraChat
        boxUrl="https://agent-b.example.com"
        storageKey="x-agent-b"
        agentName="Agent B"
        agentKind="generic"
      />,
    );

    const agentBInput = await screen.findByPlaceholderText("Message Agent B");
    await waitFor(() => expect(onAgentAAbort).toHaveBeenCalledTimes(1));

    fireEvent.change(agentBInput, { target: { value: "message for B" } });
    fireEvent.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      lateAgentARead.resolve({ done: false, value: streamChunk("LATE AGENT A") });
      await Promise.resolve();
    });

    expect(await screen.findByText("Agent B response")).toBeInTheDocument();
    expect(screen.queryByText("LATE AGENT A")).not.toBeInTheDocument();
    expect(onAgentAAbort).toHaveBeenCalledTimes(1);
  });

  it("ignores a late agent A HTTP error after the conversation identity changes", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "existing", title: "Existing session", updatedAt: Date.now() },
    ]);

    const lateAgentAResponse = deferred<Response>();
    const fetchMock = jest.fn().mockImplementationOnce(() => lateAgentAResponse.promise);
    global.fetch = fetchMock as unknown as typeof fetch;

    const { rerender } = render(
      <HivraChat
        boxUrl="https://agent-a.example.com"
        storageKey="x-agent-a-error"
        agentName="Agent A"
        agentKind="generic"
      />,
    );

    const agentAInput = await screen.findByPlaceholderText("Message Agent A");
    fireEvent.change(agentAInput, { target: { value: "message for A" } });
    fireEvent.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    rerender(
      <HivraChat
        boxUrl="https://agent-b.example.com"
        storageKey="x-agent-b-error"
        agentName="Agent B"
        agentKind="generic"
      />,
    );
    await screen.findByPlaceholderText("Message Agent B");

    await act(async () => {
      lateAgentAResponse.resolve({ ok: false, status: 503, body: null } as Response);
      await Promise.resolve();
    });

    expect(screen.queryByText(/hit an error \(HTTP 503\)/)).not.toBeInTheDocument();
    expect(screen.queryByText("message for A")).not.toBeInTheDocument();
  });

  it("aborts an active request exactly once when the chat unmounts", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "existing", title: "Existing session", updatedAt: Date.now() },
    ]);

    const pendingRead = deferred<{ done: boolean; value?: Uint8Array }>();
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(jest.fn(() => pendingRead.promise)));
    global.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = render(
      <HivraChat
        boxUrl="https://agent-a.example.com"
        storageKey="x-agent-a-unmount"
        agentName="Agent A"
        agentKind="generic"
      />,
    );

    const agentAInput = await screen.findByPlaceholderText("Message Agent A");
    fireEvent.change(agentAInput, { target: { value: "message for A" } });
    fireEvent.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal as AbortSignal;
    const onAbort = jest.fn();
    signal.addEventListener("abort", onAbort);
    expect(screen.getByRole("button", { name: "Stop response" })).toBeInTheDocument();

    unmount();

    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it("renders tool activity as a compact accessible history with observed completion", async () => {
    const read = jest.fn()
      .mockResolvedValueOnce({
        done: false,
        value: new TextEncoder().encode([
          { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls -la" } } } },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "file.txt" }] } },
          { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done" } } },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n"),
      })
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;

    render(<HivraChat boxUrl="https://box.example.com" storageKey="activity-history" agentName="Atlas" agentKind="claude" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("inspect the files");

    expect(await screen.findByRole("button", { name: "Used 1 tool" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Used 1 tool" }));
    const toolButton = await screen.findByRole("button", { name: /Bash.*ls -la/ });
    expect(toolButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toolButton);
    expect(toolButton).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("file.txt")).toBeInTheDocument();
  });

  it("marks a pending tool and response as stopped when the user interrupts", async () => {
    const pendingRead = deferred<{ done: boolean; value?: Uint8Array }>();
    const read = jest.fn().mockResolvedValueOnce({
      done: false,
      value: new TextEncoder().encode(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "tool-2", name: "Bash", input: { command: "sleep 10" } } },
      }) + "\n"),
    }).mockImplementationOnce(() => pendingRead.promise);
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;

    render(<HivraChat boxUrl="https://box.example.com" storageKey="activity-stop" agentName="Atlas" agentKind="claude" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("run the command");
    expect(await screen.findByText("Running sleep 10")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(screen.queryByText("Running sleep 10")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Used 1 tool" }));
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.getByText("Bash")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Bash.*Interrupted/ })).toBeDisabled();
    await act(async () => pendingRead.resolve({ done: false, value: new TextEncoder().encode(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Late reply" } } }) + "\n") }));
    expect(screen.queryByText("Late reply")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Thinking")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Bash.*Interrupted/ })).toBeDisabled();
    const signal = (global.fetch as jest.Mock).mock.calls[0][1].signal;
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole("status", { name: "Response stopped" })).toBeInTheDocument();
  });

  const pendingToolEvent = { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "action", name: "Bash", input: { command: "ls" } } } };
  const partialText = { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial answer" } } };

  it("preserves partial text and the stopped state after the stream settles", async () => {
    const pending = deferred<{ done: boolean }>();
    const read = jest.fn().mockResolvedValueOnce(eventChunk(partialText)).mockImplementationOnce(() => pending.promise);
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("begin");
    await screen.findByText("Partial answer");
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(screen.getByLabelText("Response stopped")).toHaveTextContent("Stopped");
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    await act(async () => pending.resolve({ done: true }));
    expect(screen.getByLabelText("Response stopped")).toBeInTheDocument();
  });

  it("distinguishes a broken stream from a user stop and preserves partial text", async () => {
    const read = jest.fn().mockResolvedValueOnce(eventChunk(pendingToolEvent, partialText)).mockRejectedValueOnce(new Error("connection lost"));
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("begin");
    expect(await screen.findByLabelText("Response failed")).toHaveTextContent("Could not complete response");
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    expect(screen.queryByLabelText("Response stopped")).not.toBeInTheDocument();
    expect(screen.queryByText("Running ls")).not.toBeInTheDocument();
  });

  it("does not infer tool completion when the stream closes without a tool result", async () => {
    const read = jest.fn().mockResolvedValueOnce(eventChunk(pendingToolEvent)).mockResolvedValueOnce({ done: true });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("begin");
    fireEvent.click(await screen.findByRole("button", { name: "Used 1 tool" }));
    expect(screen.getByRole("button", { name: /Bash.*Unconfirmed/ })).toBeDisabled();
    expect(screen.queryByText("Running ls")).not.toBeInTheDocument();
  });

  it("keeps a past tool failure in history while the agent continues responding", async () => {
    const pending = deferred<{ done: boolean }>();
    const read = jest.fn().mockResolvedValueOnce(eventChunk(partialText, pendingToolEvent, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "action", is_error: true, content: "permission denied" }] } })).mockImplementationOnce(() => pending.promise);
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("begin");
    expect(await screen.findByText("Writing")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show activity" })).toHaveAttribute("aria-expanded", "false");
    await act(async () => pending.resolve({ done: true }));
    // A failure is a muted count on the disclosure, never a headline.
    expect(screen.getByRole("button", { name: "Used 1 tool · 1 failed" })).toBeInTheDocument();
    expect(screen.queryByText("Actions include failures")).not.toBeInTheDocument();
  });

  it("retains an agent-reported error after a normal stream close", async () => {
    const read = jest.fn().mockResolvedValueOnce(eventChunk({ type: "result", is_error: true, result: "Model unavailable" })).mockResolvedValueOnce({ done: true });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("begin");
    expect(await screen.findByLabelText("Response failed")).toBeInTheDocument();
    expect(screen.getByText(/Model unavailable/)).toBeInTheDocument();
  });

  // A reply is judged by how its run ended; a warning on the way never fails it.
  async function sendWithoutWelcome(agentKind: "claude" | "codex" | "generic", events: unknown[]) {
    window.localStorage.setItem(`hivra:first-welcome:outcome${agentKind}`, "1");
    const read = jest.fn().mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, ...events)).mockResolvedValue({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey={`outcome-${agentKind}`} agentName="Atlas" agentKind={agentKind} />);
    await sendMessage("begin");
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
  }

  it("completes a Claude reply that warned on the way and ended with a successful result", async () => {
    await sendWithoutWelcome("claude", [
      { type: "_stderr", text: "MCP server docs: connection error\n" },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "All done." } } },
      { type: "result", subtype: "success", is_error: false },
      { type: "_done", code: 0 },
    ]);
    expect(screen.getByText(/All done\./)).toHaveTextContent("⚠ MCP server docs: connection error");
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("keeps a Codex warning under the reply that arrives after it, and completes the reply", async () => {
    await sendWithoutWelcome("codex", [
      { type: "thread.started", thread_id: "00000000-0000-4000-8000-000000000003" },
      { type: "item.completed", item: { id: "item_0", type: "error", message: "Model metadata for `gpt-test` not found." } },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Here is the summary." } },
      { type: "turn.completed", usage: {} },
      { type: "_done", code: 0 },
    ]);
    expect(screen.getByText(/Here is the summary\./)).toHaveTextContent("Here is the summary. ⚠ Model metadata for `gpt-test` not found.");
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("fails a Codex reply whose turn failed after its text, keeping the reason", async () => {
    await sendWithoutWelcome("codex", [
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Starting on it." } },
      { type: "error", message: "unexpected status 401 Unauthorized" },
      { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } },
      { type: "_done", code: 1 },
    ]);
    expect(screen.getByText(/Starting on it\./)).toHaveTextContent("Starting on it. ⚠ unexpected status 401 Unauthorized");
    expect(screen.getByText(/Starting on it\./).textContent?.match(/401/g)).toHaveLength(1);
    expect(screen.getByLabelText("Response failed")).toBeInTheDocument();
  });

  // While the computer swaps its agent CLI for the vetted version it refuses a
  // new run with 503 agent_updating for a few seconds.
  describe("while the computer is updating its agent CLI", () => {
    const updating = () => ({ ok: false, status: 503, body: null, json: async () => ({ code: "agent_updating", error: "The agent is being updated to a new version. Send your message again in a minute." }) });
    afterEach(() => jest.useRealTimers());

    it("keeps the message, says why it waits, and sends it again with the same run", async () => {
      jest.useFakeTimers();
      window.localStorage.setItem("hivra:first-welcome:updatingcodex", "1");
      const read = jest.fn().mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Sent after the update." } },
        { type: "turn.completed", usage: {} }, { type: "_done", code: 0 })).mockResolvedValue({ done: true, value: undefined });
      const fetchMock = jest.fn().mockResolvedValueOnce(updating()).mockResolvedValueOnce(updating()).mockResolvedValue(chatResponse(read));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="updating-codex" agentName="Atlas" agentKind="codex" />);
      await sendMessage("begin");

      expect(await screen.findByLabelText("Waiting for the agent update")).toHaveTextContent("Your computer is updating Codex to a new version. Your message will send in a moment.");
      expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
      await act(async () => { jest.advanceTimersByTime(3000); });
      await act(async () => { jest.advanceTimersByTime(5000); });
      expect(await screen.findByText(/Sent after the update\./)).toBeInTheDocument();
      expect(screen.queryByLabelText("Waiting for the agent update")).not.toBeInTheDocument();
      const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
      expect(bodies).toHaveLength(3);
      expect(new Set(bodies.map((body) => body.runId)).size).toBe(1);
      expect(bodies.every((body) => body.message === "begin")).toBe(true);
    });

    it("gives up with the computer's own reason after about two minutes", async () => {
      jest.useFakeTimers();
      window.localStorage.setItem("hivra:first-welcome:updatingclaude", "1");
      const fetchMock = jest.fn().mockResolvedValue(updating());
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="updating-claude" agentName="Atlas" agentKind="claude" />);
      await sendMessage("begin");
      expect(await screen.findByLabelText("Waiting for the agent update")).toHaveTextContent("updating Claude Code");
      for (let i = 0; i < 12; i += 1) await act(async () => { jest.advanceTimersByTime(20_000); });
      expect(await screen.findByText(/being updated to a new version/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(11);
    });
  });

  // A computer that was asleep when the message went out: wake it, send again once.
  describe("when the agent was asleep", () => {
    const previousFlag = process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;
    const goodReply = () => jest.fn().mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Back from my nap." } },
      { type: "turn.completed", usage: {} }, { type: "_done", code: 0 })).mockResolvedValue({ done: true, value: undefined });
    beforeEach(() => {
      process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = "1";
      (wakeAgent as jest.Mock).mockReset();
    });
    afterEach(() => {
      if (previousFlag === undefined) delete process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;
      else process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP = previousFlag;
    });

    it("retains a draft without passive wake and sends once after an explicit wake and readiness", async () => {
      jest.useFakeTimers();
      try {
        window.localStorage.setItem("hivra:first-welcome:sleepdraft", "1");
        (inspectChatReadiness as jest.Mock).mockResolvedValue("native_connected");
        (wakeAgent as jest.Mock).mockResolvedValueOnce({ state: "waking" }).mockResolvedValueOnce({ state: "awake" });
        const fetchMock = jest.fn().mockResolvedValue(chatResponse(goodReply()));
        global.fetch = fetchMock as unknown as typeof fetch;
        const chat = (guestPaused: boolean) => <HivraChat boxUrl="https://box.example.com" storageKey="sleep-draft" agentKind="codex" computerId="agent-1" guestPaused={guestPaused} />;
        const { rerender } = render(chat(false));
        const input = screen.getByRole("textbox");
        fireEvent.change(input, { target: { value: "Keep my draft" } });
        rerender(chat(true));
        (listBoxSessions as jest.Mock).mockClear();
        (listBoxChatRuns as jest.Mock).mockClear();
        fireEvent.focus(window);
        expect(input).toHaveValue("Keep my draft");
        expect(listBoxSessions).not.toHaveBeenCalled();
        expect(listBoxChatRuns).not.toHaveBeenCalled();
        expect(wakeAgent).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })); });
        expect(wakeAgent).toHaveBeenCalledWith("agent-1", expect.any(AbortSignal), "chat");
        expect(fetchMock).not.toHaveBeenCalled();
        await act(async () => { jest.advanceTimersByTime(1000); });
        expect(await screen.findByText(/Back from my nap/)).toBeInTheDocument();
        const posts = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/chat"));
        expect(posts).toHaveLength(1);
        expect(JSON.parse(posts[0][1].body)).toMatchObject({ message: "Keep my draft", runId: expect.any(String) });
        expect(inspectChatReadiness).toHaveBeenCalledWith("https://box.example.com", "codex", undefined);
      } finally { jest.useRealTimers(); }
    });

    it("doesn't post when wake fails, keeps the draft and delivers once after the owner retries", async () => {
      (wakeAgent as jest.Mock).mockResolvedValueOnce({ state: "failed", message: "No host headroom." }).mockResolvedValueOnce({ state: "awake" });
      (inspectChatReadiness as jest.Mock).mockResolvedValue("native_connected");
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(goodReply()));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" agentKind="codex" computerId="agent-1" guestPaused />);
      await sendMessage("Do not lose this");
      expect(await screen.findByText(/No host headroom/)).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toHaveValue("Do not lose this");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(await screen.findByText(/Back from my nap/)).toBeInTheDocument();
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/chat"))).toHaveLength(1);
    });

    it("doesn't send if the owner leaves while a wake is pending", async () => {
      let finishWake!: (value: { state: "awake" }) => void;
      (wakeAgent as jest.Mock).mockReturnValue(new Promise((resolve) => { finishWake = resolve; }));
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      const { unmount } = render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" computerId="agent-1" guestPaused />);
      await sendMessage("Do not send after leaving");
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      const signal = (wakeAgent as jest.Mock).mock.calls[0][1] as AbortSignal;
      unmount();
      expect(signal.aborted).toBe(true);
      await act(async () => { finishWake({ state: "awake" }); });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("restores an unsubmitted draft on reopen without posting it", async () => {
      (listBoxChatRuns as jest.Mock).mockResolvedValue([]);
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      window.localStorage.setItem("hivra_sessions_reopendraft", JSON.stringify([{
        id: "stored-session", title: "Draft", messages: [], createdAt: 1, loaded: true,
      }]));
      window.localStorage.setItem("hivra_draft_reopendraft_stored-session", "Still a draft");
      render(<HivraChat boxUrl="https://box.example.com" storageKey="reopen-draft" agentName="Atlas" computerId="agent-1" guestPaused={false} />);
      expect(await screen.findByDisplayValue("Still a draft")).toBeInTheDocument();
      expect(wakeAgent).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    const typingChat = (guestPaused = true, generation: number | null = 7) =>
      <HivraChat boxUrl="https://box.example.com" storageKey="typing-wake" agentKind="codex" computerId="agent-1" guestPaused={guestPaused} typingWakeGeneration={generation ?? undefined} />;
    function typeDraft(value: string, inputType = "insertText") {
      const composer = screen.getByRole<HTMLTextAreaElement>("textbox");
      fireEvent.change(composer, { target: { value } });
      // jsdom cannot create a browser-trusted event; supply that event at the handler boundary.
      mockComposerInput?.({ isTrusted: true, nativeEvent: { inputType }, currentTarget: composer } as unknown as React.FormEvent<HTMLTextAreaElement>);
    }

    it("waits for a visible owner chat and shares its one open wake and readiness with Send", async () => {
      const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      let finishCheck!: (result: string) => void;
      const readiness = new Promise((resolve) => { finishCheck = resolve; });
      (inspectChatReadiness as jest.Mock).mockReturnValue(readiness);
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "awake" });
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(goodReply()));
      global.fetch = fetchMock as unknown as typeof fetch;
      const scope = createChatWakeReadiness();
      try {
        render(<HivraChat boxUrl="https://box.example.com" storageKey="open-wake" agentKind="codex" computerId="agent-1" guestPaused typingWakeGeneration={7} preWakeOnOpen wakeReadiness={scope} />);
        expect(wakeAgent).not.toHaveBeenCalled();
        visibility.mockReturnValue("visible");
        await act(async () => {
          fireEvent(document, new Event("visibilitychange"));
          fireEvent(document, new Event("visibilitychange"));
        });
        expect(wakeAgent).toHaveBeenCalledTimes(1);
        expect(wakeAgent).toHaveBeenCalledWith("agent-1", expect.any(AbortSignal), "chat-open");
        expect(inspectChatReadiness).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        await act(async () => { typeDraft("Send after the same wake"); });
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));
        expect(wakeAgent).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        await act(async () => { finishCheck("native_connected"); });
        expect(await screen.findByText(/Back from my nap/)).toBeInTheDocument();
        expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/chat"))).toHaveLength(1);
      } finally {
        visibility.mockRestore();
      }
    });

    it("wakes on the first trusted input after the chat pauses, before an owner row poll changes its generation", async () => {
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "awake" });
      (inspectChatReadiness as jest.Mock).mockResolvedValue("provider_configured");
      const { rerender } = render(typingChat(false, 6));
      await act(async () => { typeDraft("H"); });
      expect(wakeAgent).not.toHaveBeenCalled();
      rerender(typingChat(true, 6));
      await act(async () => { typeDraft("He"); });
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(wakeAgent).toHaveBeenCalledWith("agent-1", expect.any(AbortSignal), "chat-typing");
    });

    it("does not pre-wake on draft restoration, focus, synthetic input, paste or deletion", () => {
      window.localStorage.setItem("hivra_sessions_typingwake", JSON.stringify([{
        id: "stored-session", title: "Draft", messages: [], createdAt: 1, loaded: true,
      }]));
      window.localStorage.setItem("hivra_draft_typingwake_stored-session", "Saved draft");
      render(typingChat());
      const composer = screen.getByRole("textbox");
      expect(composer).toHaveValue("Saved draft");
      fireEvent.focus(composer);
      fireEvent.keyDown(composer, { key: "a" });
      fireEvent.input(composer, { inputType: "insertText", target: { value: "Synthetic" } });
      typeDraft("Pasted", "insertFromPaste");
      typeDraft("Paste", "deleteContentBackward");
      expect(wakeAgent).not.toHaveBeenCalled();
    });

    it("starts one wake on typing, shares its pending readiness with Send, and only posts after readiness", async () => {
      let finishCheck!: (result: string) => void;
      const readiness = new Promise((resolve) => { finishCheck = resolve; });
      (inspectChatReadiness as jest.Mock).mockReturnValue(readiness);
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "awake" });
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(goodReply()));
      global.fetch = fetchMock as unknown as typeof fetch;
      const { rerender } = render(typingChat());
      await act(async () => { typeDraft("H"); typeDraft("Hello"); });
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(wakeAgent).toHaveBeenCalledWith("agent-1", expect.any(AbortSignal), "chat-typing");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(inspectChatReadiness).toHaveBeenCalledTimes(1);
      rerender(typingChat(false, null));
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(fetchMock).not.toHaveBeenCalled();
      await act(async () => { finishCheck("provider_configured"); });
      expect(await screen.findByText(/Back from my nap/)).toBeInTheDocument();
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(inspectChatReadiness).toHaveBeenCalledTimes(1);
      const posts = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/chat"));
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0][1].body)).toMatchObject({ message: "Hello" });
    });

    it.each(["recovered", "auth refusal", "transport failure", "expired", "new sleep", "new credential", "ambiguous POST"])("coordinates the dashboard and Send: %s", async (scenario) => {
      jest.useFakeTimers();
      try {
        const actual = jest.requireActual<typeof import("@/lib/hivra/chat-readiness")>("@/lib/hivra/chat-readiness");
        jest.mocked(inspectChatReadiness).mockImplementation(actual.inspectChatReadiness);
        const wake = deferred<{ state: "awake"; wakeMs: null }>();
        jest.mocked(wakeAgent).mockReturnValue(wake.promise);
        const retry = deferred<Response>();
        const reads = jest.fn()
          .mockRejectedValueOnce(new TypeError("Failed to fetch"))
          .mockReturnValueOnce(retry.promise);
        const posts = jest.fn().mockImplementation(() => scenario === "ambiguous POST"
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Promise.resolve(chatResponse(goodReply())));
        global.fetch = jest.fn((url: string, options?: RequestInit) => {
          if (url.endsWith("/api/login/status")) return reads(url, options);
          if (url.endsWith("/api/chat")) return posts(url, options);
          return Promise.reject(new TypeError("No run log in fixture"));
        }) as unknown as typeof fetch;
        const initial = createChatWakeReadiness();
        function OwnerRow({ awake, scope, token }: { awake: boolean; scope: typeof initial; token: string }) {
          const readiness = useChatReadiness("agent-1", awake ? "running" : undefined, "https://box.example.com", "claude-code", token, awake ? 1 : 0, scope);
          return <>
            <output aria-label="Owner readiness">{readiness ?? "checking"}</output>
            <HivraChat boxUrl="https://box.example.com" storageKey="typing-wake" agentKind="claude" computerId="agent-1"
              guestPaused={readiness !== "native_connected"} typingWakeGeneration={awake ? 9 : 7} wakeReadiness={scope} token={token} />
          </>;
        }
        const { rerender } = render(<OwnerRow awake={false} scope={initial} token="fixture" />);
        await act(async () => { typeDraft("Hello"); });
        if (scenario !== "ambiguous POST") fireEvent.click(screen.getByRole("button", { name: "Send message" }));
        rerender(<OwnerRow awake scope={initial} token="fixture" />);
        expect(reads).not.toHaveBeenCalled();
        await act(async () => { wake.resolve({ state: "awake", wakeMs: null }); });
        expect(reads).toHaveBeenCalledTimes(1);
        expect(posts).not.toHaveBeenCalled();
        await act(async () => { await jest.advanceTimersByTimeAsync(1000); });
        expect(reads).toHaveBeenCalledTimes(2);
        expect(posts).not.toHaveBeenCalled();
        if (scenario === "new sleep" || scenario === "new credential") {
          rerender(<OwnerRow awake={false} scope={createChatWakeReadiness()} token={scenario === "new credential" ? "replacement" : "fixture"} />);
        }
        await act(async () => {
          if (scenario === "expired") await jest.advanceTimersByTimeAsync(10000);
          if (scenario === "transport failure") retry.reject(new TypeError("Failed to fetch again"));
          else retry.resolve({ ok: scenario !== "auth refusal", status: scenario === "auth refusal" ? 401 : 200, json: async () => ({ loggedIn: true }) } as Response);
          await jest.advanceTimersByTimeAsync(1000);
        });
        if (scenario === "ambiguous POST") {
          expect(posts).not.toHaveBeenCalled();
          fireEvent.click(screen.getByRole("button", { name: "Send message" }));
          await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
        }
        const admitted = scenario === "recovered" || scenario === "ambiguous POST";
        expect(posts).toHaveBeenCalledTimes(admitted ? 1 : 0);
        expect(wakeAgent).toHaveBeenCalledTimes(1);
        expect(reads).toHaveBeenCalledTimes(2);
        if (admitted) {
          expect(screen.getByLabelText("Owner readiness")).toHaveTextContent("native_connected");
          expect(JSON.parse(posts.mock.calls[0][1].body)).toMatchObject({ message: "Hello", runId: expect.any(String) });
        }
      } finally { jest.useRealTimers(); }
    });

    it("does not keep retrying a failed typing wake and leaves an explicit Send retry available", async () => {
      (wakeAgent as jest.Mock).mockResolvedValueOnce({ state: "failed", message: "No host headroom." }).mockResolvedValueOnce({ state: "awake" });
      (inspectChatReadiness as jest.Mock).mockResolvedValue("native_connected");
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(goodReply()));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(typingChat());
      await act(async () => { typeDraft("H"); });
      typeDraft("Hello");
      expect(screen.getByRole("textbox")).toHaveValue("Hello");
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(await screen.findByText(/Back from my nap/)).toBeInTheDocument();
      expect(wakeAgent).toHaveBeenNthCalledWith(2, "agent-1", expect.any(AbortSignal), "chat");
    });

    it("does not reuse typing readiness from an older sleep generation", async () => {
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "awake" });
      (inspectChatReadiness as jest.Mock).mockResolvedValue("native_connected");
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(goodReply()));
      global.fetch = fetchMock as unknown as typeof fetch;
      const { rerender } = render(typingChat());
      await act(async () => { typeDraft("Hello"); });
      expect(inspectChatReadiness).toHaveBeenCalledTimes(1);
      rerender(typingChat(true, 9));
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(await screen.findByText(/Back from my nap/)).toBeInTheDocument();
      expect(wakeAgent).toHaveBeenNthCalledWith(2, "agent-1", expect.any(AbortSignal), "chat");
      expect(inspectChatReadiness).toHaveBeenCalledTimes(2);
    });

    it("cancels a shared typing wake when the owner stops their pending send", async () => {
      let finishWake!: (value: { state: "awake" }) => void;
      (wakeAgent as jest.Mock).mockReturnValue(new Promise((resolve) => { finishWake = resolve; }));
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      render(typingChat());
      typeDraft("Do not send");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      const signal = (wakeAgent as jest.Mock).mock.calls[0][1] as AbortSignal;
      fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
      expect(signal.aborted).toBe(true);
      await act(async () => { finishWake({ state: "awake" }); });
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("wakes it after a network failure and sends the same message again", async () => {
      window.localStorage.setItem("hivra:first-welcome:napcodex", "1");
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "awake", wakeMs: 1200 });
      let posts = 0;
      const fetchMock = jest.fn((url: string) => {
        if (!String(url).endsWith("/api/chat")) return Promise.reject(new TypeError("Failed to fetch"));
        posts += 1;
        return posts === 1 ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve(chatResponse(goodReply()));
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="nap-codex" agentName="Atlas" agentKind="codex" instanceId="agent-1" />);
      await sendMessage("hello");
      expect(await screen.findByText(/Back from my nap\./)).toBeInTheDocument();
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(wakeAgent).toHaveBeenCalledWith("agent-1");
      const bodies = fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith("/api/chat"))
        .map((call) => JSON.parse(String(((call as unknown[])[1] as RequestInit).body)));
      expect(bodies).toHaveLength(2);
      expect(new Set(bodies.map((body) => body.runId)).size).toBe(1);
      expect(bodies.every((body) => body.message === "hello")).toBe(true);
      expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
    });

    it("wakes it after a 503 that is not an update, and tries once only", async () => {
      window.localStorage.setItem("hivra:first-welcome:napclaude", "1");
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "awake", wakeMs: 900 });
      const unavailable = { ok: false, status: 503, body: null, json: async () => ({ error: "Service unavailable" }) };
      const fetchMock = jest.fn().mockResolvedValueOnce(unavailable).mockResolvedValue(unavailable);
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="nap-claude" agentName="Atlas" agentKind="claude" computerId="agent-2" />);
      await sendMessage("hello");
      expect(await screen.findByText(/Service unavailable/)).toBeInTheDocument();
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(wakeAgent).toHaveBeenCalledWith("agent-2");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("sends nothing again when the wake did not work", async () => {
      window.localStorage.setItem("hivra:first-welcome:napfail", "1");
      (wakeAgent as jest.Mock).mockResolvedValue({ state: "failed", message: "Could not wake." });
      const fetchMock = jest.fn().mockRejectedValue(new TypeError("Failed to fetch"));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="nap-fail" agentName="Atlas" agentKind="codex" instanceId="agent-3" />);
      await sendMessage("hello");
      expect(await screen.findByText(/Couldn't reach your agent/, {}, { timeout: 4000 })).toBeInTheDocument();
      expect(wakeAgent).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText("Waiting for the agent update")).not.toBeInTheDocument();
    });

    it("does not wake anything when sleep is switched off", async () => {
      delete process.env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP;
      window.localStorage.setItem("hivra:first-welcome:napoff", "1");
      const fetchMock = jest.fn().mockRejectedValue(new TypeError("Failed to fetch"));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="nap-off" agentName="Atlas" agentKind="codex" instanceId="agent-4" />);
      await sendMessage("hello");
      expect(await screen.findByText(/Couldn't reach your agent/, {}, { timeout: 4000 })).toBeInTheDocument();
      expect(wakeAgent).not.toHaveBeenCalled();
    });
  });

  it("judges an agent with no final event of its own by how its process exited", async () => {
    await sendWithoutWelcome("generic", [
      { type: "_stderr", text: "warning: deprecated flag, error-prone\n" },
      { type: "_text", text: "Answer." },
      { type: "_done", code: 0 },
    ]);
    expect(screen.getByText(/Answer\./)).toHaveTextContent("Answer. ⚠ warning: deprecated flag, error-prone");
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("fails a reply whose agent exited with an error without saying why", async () => {
    await sendWithoutWelcome("generic", [
      { type: "_text", text: "Half an answer" },
      { type: "_done", code: 2 },
    ]);
    expect(screen.getByText("Half an answer")).toBeInTheDocument();
    expect(screen.getByLabelText("Response failed")).toHaveTextContent("Could not complete response");
  });

  // A computer still on the chat gateway from before detached runs, whose
  // agent could not start, streams one line, byte for byte what that gateway's
  // `child.on("error")` writes, and closes: no `_run`, no `_done`, and the
  // message has no newline of its own.
  function olderGatewaySpawnError(bin: string) {
    return jest.fn()
      .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(JSON.stringify({ type: "_stderr", text: `spawn error: spawn ${bin} ENOENT` }) + "\n") })
      .mockResolvedValue({ done: true, value: undefined });
  }

  it.each([
    ["codex", "/home/user/.npm-global/bin/codex"],
    ["claude", "/home/user/.local/bin/claude"],
    ["generic", "/home/user/.local/bin/agent"],
  ] as const)("fails a %s reply whose agent could not start on a computer with the older chat gateway, and says why", async (agentKind, bin) => {
    window.localStorage.setItem(`hivra:first-welcome:oldergateway${agentKind}`, "1");
    global.fetch = jest.fn().mockResolvedValue(chatResponse(olderGatewaySpawnError(bin))) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey={`older-gateway-${agentKind}`} agentName="Atlas" agentKind={agentKind} />);
    await sendMessage("begin");

    expect(await screen.findByLabelText("Response failed")).toHaveTextContent("Could not complete response");
    expect(screen.getByText(/spawn error:/)).toHaveTextContent(`⚠ spawn error: spawn ${bin} ENOENT`);
  });

  it("keeps the reason a Codex welcome could not start on a computer with the older chat gateway", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementationOnce(() => Promise.resolve(chatResponse(olderGatewaySpawnError("/home/user/.npm-global/bin/codex"))));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-older-gateway" token="box-token" agentName="Atlas" agentKind="codex" />);

    expect(await screen.findByLabelText("Response failed")).toHaveTextContent("Could not complete response");
    expect(screen.getByText(/spawn error:/)).toHaveTextContent("⚠ spawn error: spawn /home/user/.npm-global/bin/codex ENOENT");
    expect(screen.queryByText(/finished without replying/)).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("labels the composer, grows up to its cap, shrinks, and preserves IME input", async () => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    const input = screen.getByRole("textbox", { name: "Message Atlas" });
    Object.defineProperty(input, "scrollHeight", { configurable: true, value: 100 });
    fireEvent.change(input, { target: { value: "first\nsecond" } });
    expect(input).toHaveStyle({ height: "100px", overflowY: "hidden" });
    Object.defineProperty(input, "scrollHeight", { configurable: true, value: 240 });
    fireEvent.change(input, { target: { value: "many lines" } });
    expect(input).toHaveStyle({ height: "160px", overflowY: "auto" });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(global.fetch).not.toHaveBeenCalled();
    Object.defineProperty(input, "scrollHeight", { configurable: true, value: 30 });
    fireEvent.change(input, { target: { value: "" } });
    expect(input).toHaveStyle({ height: "44px", overflowY: "hidden" });
  });

  function runningToolEvent(id: string, command: string) {
    return { type: "stream_event", event: { type: "content_block_start", content_block: {
      type: "tool_use", id, name: "Bash", input: { command },
    } } };
  }

  it("summarizes concurrent tools and keeps their details in accessible history", async () => {
    const pending = deferred<{ done: boolean }>();
    const read = jest.fn().mockResolvedValueOnce(eventChunk(runningToolEvent("one", "ls"), runningToolEvent("two", "pwd")))
      .mockImplementationOnce(() => pending.promise);
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("inspect");
    await screen.findByText("Running pwd · 2 running");
    fireEvent.click(screen.getByRole("button", { name: "Show activity" }));
    expect(screen.getByRole("button", { name: "Bash · ls — Running" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Bash · pwd — Running" })).toBeVisible();
    expect(screen.queryByText(/previous action/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Thinking")).not.toBeInTheDocument();
    await act(async () => { pending.resolve({ done: true }); });
    expect(screen.getByRole("button", { name: "Used 2 tools" })).toBeInTheDocument();
    expect(screen.queryByText("Completed")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Unconfirmed/ })).toHaveLength(2);
  });

  it("reports an observed tool error without inventing successful completion at EOF", async () => {
    const read = jest.fn().mockResolvedValueOnce(eventChunk(runningToolEvent("one", "bad-command"), {
      type: "user", message: { content: [{ type: "tool_result", tool_use_id: "one", is_error: true, content: "Command failed" }] },
    })).mockResolvedValueOnce({ done: true });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("run");
    fireEvent.click(await screen.findByRole("button", { name: "Used 1 tool · 1 failed" }));
    expect(screen.queryByText("Actions include failures")).not.toBeInTheDocument();
    const tool = screen.getByRole("button", { name: /bad-command — Failed/ });
    tool.focus();
    expect(tool).toHaveFocus();
    fireEvent.click(tool);
    expect(document.getElementById(tool.getAttribute("aria-controls")!)).toHaveTextContent("Command failed");
    expect(screen.queryByText("Completed")).not.toBeInTheDocument();
  });

  it("preserves partial text and displays a failure when the stream rejects", async () => {
    const pending = deferred<{ done: boolean }>();
    const read = jest.fn().mockResolvedValueOnce(eventChunk({ type: "stream_event", event: {
      type: "content_block_delta", delta: { type: "text_delta", text: "Partial answer" },
    } })).mockImplementationOnce(() => pending.promise);
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("answer");
    await screen.findByText("Partial answer");
    await act(async () => { pending.reject(new Error("connection lost")); });
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Response failed" })).toHaveTextContent("Could not complete response");
    expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
  });

  it("grows the named composer to its cap and preserves Shift+Enter and IME input", async () => {
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    const textarea = screen.getByRole("textbox", { name: "Message Atlas" });
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 100 });
    fireEvent.change(textarea, { target: { value: "line one\nline two" } });
    expect(textarea).toHaveStyle({ height: "100px", overflowY: "hidden" });
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 200 });
    fireEvent.change(textarea, { target: { value: "longer draft" } });
    expect(textarea).toHaveStyle({ height: "160px", overflowY: "auto" });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    expect(fetchMock).not.toHaveBeenCalled();
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 20 });
    fireEvent.change(textarea, { target: { value: "" } });
    expect(textarea).toHaveStyle({ height: "44px", overflowY: "hidden" });
  });

  it("reports waiting and then text streaming without inventing reasoning", async () => {
    const first = deferred<{ done: boolean; value?: Uint8Array }>();
    const last = deferred<{ done: boolean }>();
    const read = jest.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => last.promise);
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("begin");
    expect(await screen.findByText("Thinking")).toBeVisible();
    expect(screen.queryByLabelText("Thinking")).not.toBeInTheDocument();
    await act(async () => first.resolve(eventChunk(partialText)));
    expect(screen.getByText("Writing")).toBeVisible();
    await act(async () => last.resolve({ done: true }));
    expect(screen.queryByText("Writing")).not.toBeInTheDocument();
    expect(screen.getByText("Partial answer")).toBeVisible();
  });

  it("keeps disclosure targets mounted and hidden until opened above the response", async () => {
    const read = jest.fn().mockResolvedValueOnce(eventChunk(partialText, pendingToolEvent, {
      type: "user", message: { content: [{ type: "tool_result", tool_use_id: "action", content: "file.txt" }] },
    })).mockResolvedValueOnce({ done: true });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("inspect");
    const history = await screen.findByRole("button", { name: "Used 1 tool" });
    const target = document.getElementById(history.getAttribute("aria-controls")!);
    expect(target).not.toBeVisible();
    // The work trail is one quiet line above the reply, not a footer under it.
    expect(screen.getByText("Partial answer").compareDocumentPosition(history) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    history.focus();
    expect(history).toHaveFocus();
    fireEvent.click(history);
    expect(history).toHaveAttribute("aria-expanded", "true");
    expect(target).toBeVisible();
    const tool = screen.getByRole("button", { name: /Bash.*Completed/ });
    const output = document.getElementById(tool.getAttribute("aria-controls")!);
    expect(output).not.toBeVisible();
    fireEvent.click(tool);
    expect(output).toBeVisible();
    fireEvent.click(history);
    expect(target).not.toBeVisible();
  });

  it("coalesces pending scrolls, preserves reading position, and returns to the latest message", async () => {
    const frames: FrameRequestCallback[] = [];
    const request = jest.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancel = jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      const { unmount } = render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      // Session hydration cancels its old frame; welcome updates reuse the pending one.
      expect(request.mock.calls.length - cancel.mock.calls.length).toBe(1);
      const pendingFrame = frames.length - 1;
      const pane = screen.getByRole("region", { name: "Conversation" });
      Object.defineProperties(pane, {
        scrollHeight: { configurable: true, value: 1500 },
        clientHeight: { configurable: true, value: 500 },
        scrollTop: { configurable: true, writable: true, value: 200 },
      });
      fireEvent.scroll(pane);
      expect(screen.getByRole("button", { name: "Return to latest" })).toBeVisible();
      act(() => frames[pendingFrame](0));
      expect(pane.scrollTop).toBe(200);
      fireEvent.click(screen.getByRole("button", { name: "Return to latest" }));
      expect(request).toHaveBeenCalledTimes(pendingFrame + 2);
      act(() => frames[pendingFrame + 1](16));
      expect(pane.scrollTop).toBe(1500);
      expect(screen.queryByRole("button", { name: "Return to latest" })).not.toBeInTheDocument();
      pane.scrollTop = 200;
      fireEvent.scroll(pane);
      pane.scrollTop = 1000;
      fireEvent.scroll(pane);
      expect(screen.queryByRole("button", { name: "Return to latest" })).not.toBeInTheDocument();
      unmount();
    } finally {
      request.mockRestore();
      cancel.mockRestore();
    }
  });

  describe("autoscroll while streaming", () => {
    const setup = async () => {
      const frames: FrameRequestCallback[] = [];
      const request = jest.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
      const cancel = jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
      const view = render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const pane = screen.getByRole("region", { name: "Conversation" });
      let scrollHeight = 1500;
      Object.defineProperties(pane, {
        scrollHeight: { configurable: true, get: () => scrollHeight },
        clientHeight: { configurable: true, value: 500 },
        scrollTop: { configurable: true, writable: true, value: 1000 },
      });
      // Pinned at the bottom (max scrollTop is 1000), following the stream.
      fireEvent.scroll(pane);
      const flush = () => act(() => frames.splice(0).forEach((frame) => frame(0)));
      return {
        pane, flush, setScrollHeight: (h: number) => { scrollHeight = h; },
        cleanup: () => { view.unmount(); request.mockRestore(); cancel.mockRestore(); },
      };
    };

    it("a small scroll-up with no wheel, touch or key input is not undone by the next token", async () => {
      const { pane, flush, cleanup } = await setup();
      try {
        // Browser Find or a screen-reader cursor: 50px up, well inside the old 80px band.
        pane.scrollTop = 950;
        fireEvent.scroll(pane);
        expect(screen.getByRole("button", { name: "Return to latest" })).toBeVisible();
        // The next streamed token asks for a pin.
        flush();
        expect(pane.scrollTop).toBe(950);
      } finally { cleanup(); }
    });

    it("a large scroll-up with no input stays put", async () => {
      const { pane, flush, cleanup } = await setup();
      try {
        pane.scrollTop = 300;
        fireEvent.scroll(pane);
        flush();
        expect(pane.scrollTop).toBe(300);
        expect(screen.getByRole("button", { name: "Return to latest" })).toBeVisible();
      } finally { cleanup(); }
    });

    it("scrolling back to the bottom resumes following", async () => {
      const { pane, cleanup } = await setup();
      try {
        pane.scrollTop = 950;
        fireEvent.scroll(pane);
        expect(screen.getByRole("button", { name: "Return to latest" })).toBeVisible();
        pane.scrollTop = 1000;
        fireEvent.scroll(pane);
        expect(screen.queryByRole("button", { name: "Return to latest" })).not.toBeInTheDocument();
      } finally { cleanup(); }
    });

    it("the browser clamping scrollTop when content shrinks is not a scroll-up", async () => {
      const { pane, setScrollHeight, cleanup } = await setup();
      try {
        setScrollHeight(1400);
        pane.scrollTop = 900; // clamped to the new max
        fireEvent.scroll(pane);
        expect(screen.queryByRole("button", { name: "Return to latest" })).not.toBeInTheDocument();
      } finally { cleanup(); }
    });

    it("Return to latest moves keyboard focus to the conversation instead of dropping it", async () => {
      const { pane, cleanup } = await setup();
      try {
        pane.scrollTop = 300;
        fireEvent.scroll(pane);
        const button = screen.getByRole("button", { name: "Return to latest" });
        button.focus();
        fireEvent.click(button);
        expect(screen.queryByRole("button", { name: "Return to latest" })).not.toBeInTheDocument();
        expect(pane).toHaveFocus();
      } finally { cleanup(); }
    });

    it("the conversation is a focusable scroll region and session rows are real buttons", async () => {
      const { pane, cleanup } = await setup();
      try {
        expect(pane).toHaveAttribute("tabindex", "0");
        fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
        const rows = screen.getAllByRole("button").filter((el) => el.hasAttribute("aria-current"));
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.tagName).toBe("BUTTON");
          expect(row).not.toHaveAttribute("tabindex", "-1");
        }
      } finally { cleanup(); }
    });
  });

  it("keeps an empty chat at the top instead of pinning its greeting out of view", async () => {
    window.localStorage.setItem("hivra:first-welcome:empty-scroll", "1");
    const frames: FrameRequestCallback[] = [];
    const request = jest.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancel = jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      render(<HivraChat boxUrl="https://box.example.com" storageKey="empty-scroll" agentName="Atlas" />);
      await waitFor(() => expect(listBoxSessions).toHaveBeenCalled());
      const pane = screen.getByRole("region", { name: "Conversation" });
      expect(pane).toHaveAttribute("data-empty", "true");
      Object.defineProperties(pane, {
        scrollHeight: { configurable: true, value: 900 },
        clientHeight: { configurable: true, value: 300 },
        scrollTop: { configurable: true, writable: true, value: 400 },
      });
      fireEvent.click(screen.getByRole("button", { name: "New chat" }));
      act(() => frames.splice(0).forEach((frame) => frame(0)));
      expect(pane.scrollTop).toBe(0);
      fireEvent.scroll(pane);
      expect(screen.queryByRole("button", { name: "Return to latest" })).not.toBeInTheDocument();
    } finally {
      request.mockRestore();
      cancel.mockRestore();
    }
  });

  it("cancels a pending scroll frame when the conversation unmounts", async () => {
    const request = jest.spyOn(window, "requestAnimationFrame").mockReturnValue(42);
    const cancel = jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      const { unmount } = render(<HivraChat boxUrl="https://box.example.com" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      unmount();
      expect(cancel).toHaveBeenCalledWith(42);
    } finally {
      request.mockRestore();
      cancel.mockRestore();
    }
  });

  it("sends on Enter with a fine pointer and labels the key as send", async () => {
    const fetchMock = mockChatFetchOk();
    render(<HivraChat boxUrl="https://box.example.com" storageKey="fine-composer" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    const textarea = screen.getByRole("textbox", { name: "Message Atlas" });
    expect(textarea).toHaveAttribute("enterkeyhint", "send");
    fireEvent.change(textarea, { target: { value: "ship it" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("lets Return insert a newline on touch keyboards and sends only from the Send button", async () => {
    const restore = mockMatchMedia([COARSE_POINTER, PHONE_WIDTH]);
    try {
      const fetchMock = mockChatFetchOk();
      render(<HivraChat boxUrl="https://box.example.com" storageKey="touch-composer" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const textarea = screen.getByRole("textbox", { name: "Message Atlas" });
      expect(textarea).toHaveAttribute("enterkeyhint", "enter");
      expect(textarea).toHaveAttribute("autocapitalize", "sentences");
      fireEvent.change(textarea, { target: { value: "first line" } });
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(fetchMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    } finally {
      restore();
    }
  });

  it("closes the chats drawer after picking a session on a phone", async () => {
    const restore = mockMatchMedia([PHONE_WIDTH]);
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "remote-1", title: "Deploy notes", updatedAt: Date.now() + 1000 },
    ]);
    try {
      render(<HivraChat boxUrl="https://box.example.com" storageKey="rail-phone" token="box-token" agentName="Atlas" />);
      await waitFor(() => expect(listBoxSessions).toHaveBeenCalled());
      fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
      expect(screen.getByRole("button", { name: "Hide chats" })).toBeInTheDocument();
      fireEvent.click(await screen.findByRole("button", { name: /Deploy notes/ }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole("button", { name: "Show chats" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Deploy notes/ })).not.toBeInTheDocument();
      await waitFor(() => expect(readBoxSession).toHaveBeenCalledWith("https://box.example.com", "remote-1", "box-token"));

      fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
      fireEvent.click(screen.getByRole("button", { name: "Close chats" }));
      expect(screen.queryByRole("button", { name: /Deploy notes/ })).not.toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("treats the phone chats drawer as a modal dialog for focus", async () => {
    const restore = mockMatchMedia([PHONE_WIDTH]);
    try {
      render(<HivraChat boxUrl="https://box.example.com" storageKey="rail-focus" token="box-token" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const toggle = screen.getByRole("button", { name: "Show chats" });
      const column = screen.getByRole("region", { name: "Conversation" }).parentElement!;

      fireEvent.click(toggle);
      const drawer = screen.getByRole("dialog", { name: "Chats" });
      expect(drawer).toHaveAttribute("aria-modal", "true");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(column).toHaveAttribute("inert");
      const newChat = within(drawer).getByRole("button", { name: /New chat/ });
      const close = within(drawer).getByRole("button", { name: "Close chats" });
      expect(newChat).toHaveFocus();

      // Tab wraps inside the drawer instead of reaching the chat behind it.
      fireEvent.keyDown(newChat, { key: "Tab", shiftKey: true });
      expect(within(drawer).getAllByRole("button").at(-1)).toHaveFocus();
      close.focus();
      fireEvent.keyDown(close, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Chats" })).not.toBeInTheDocument();
      expect(column).not.toHaveAttribute("inert");
      expect(toggle).toHaveFocus();

      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Close chats" }));
      expect(toggle).toHaveFocus();
    } finally {
      restore();
    }
  });

  it("keeps the inline chats column non-modal on wider screens", async () => {
    render(<HivraChat boxUrl="https://box.example.com" storageKey="rail-wide-focus" token="box-token" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    const toggle = screen.getByRole("button", { name: "Show chats" });
    toggle.focus();
    fireEvent.click(toggle);
    expect(screen.queryByRole("dialog", { name: "Chats" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Conversation" }).parentElement).not.toHaveAttribute("inert");
    expect(toggle).toHaveFocus();
  });

  it("keeps the chats column open after picking a session on wider screens", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "remote-1", title: "Deploy notes", updatedAt: Date.now() + 1000 },
    ]);
    render(<HivraChat boxUrl="https://box.example.com" storageKey="rail-desktop" token="box-token" agentName="Atlas" />);
    await waitFor(() => expect(listBoxSessions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
    fireEvent.click(await screen.findByRole("button", { name: /Deploy notes/ }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Hide chats" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Deploy notes/ })).toBeInTheDocument();
  });

  it("needs a second tap to delete a chat", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "remote-1", title: "Deploy notes", updatedAt: Date.now() + 1000 },
    ]);
    render(<HivraChat boxUrl="https://box.example.com" storageKey="rail-delete" token="box-token" agentName="Atlas" />);
    await waitFor(() => expect(listBoxSessions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
    const row = (await screen.findByRole("button", { name: /Deploy notes/ })).parentElement!;
    fireEvent.click(within(row).getByRole("button", { name: "Delete chat" }));
    expect(screen.getByRole("button", { name: /Deploy notes/ })).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Confirm delete chat" }));
    expect(screen.queryByRole("button", { name: /Deploy notes/ })).not.toBeInTheDocument();
  });

  it("explains an oversize attachment instead of dropping it", async () => {
    const { container } = render(<HivraChat boxUrl="https://box.example.com" storageKey="attach-big" token="box-token" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    const big = new File(["x"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(big, "size", { value: 11.2 * 1024 * 1024 });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [big] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("This file is 11.2 MB — the limit is 8 MB");
    expect(uploadBoxFile).not.toHaveBeenCalled();
  });

  it("reports a failed upload inline", async () => {
    (uploadBoxFile as jest.Mock).mockResolvedValue({ ok: false, error: "HTTP 500" });
    const { container } = render(<HivraChat boxUrl="https://box.example.com" storageKey="attach-fail" token="box-token" agentName="Atlas" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Upload failed — try again");
    expect(uploadBoxFile).toHaveBeenCalledWith("https://box.example.com", "notes.txt", expect.any(String), "box-token");
    expect(screen.queryByRole("button", { name: "Remove notes.txt" })).not.toBeInTheDocument();
  });

  it("renders every fenced block as a code block, wraps tables, and opens links in a new tab", () => {
    const { pre, table, a } = CHAT_MARKDOWN_COMPONENTS;
    render(
      <div>
        {pre({ children: <code className="language-sh">{"npm test -- --runInBand\n"}</code> })}
        {pre({ children: <code>{"one-line command"}</code> })}
        {table({ children: <tbody><tr><td>cell</td></tr></tbody> })}
        {a({ href: "https://example.com/docs", children: "docs" })}
      </div>,
    );
    expect(screen.getByText("npm test -- --runInBand").tagName).toBe("PRE");
    expect(screen.getByText("one-line command").tagName).toBe("PRE");
    expect(screen.getByRole("table").parentElement).toHaveClass("chat-md-table-wrapper");
    const link = screen.getByRole("link", { name: "docs" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("keeps an image in an agent reply from loading until the owner asks for it", () => {
    const Image = CHAT_MARKDOWN_COMPONENTS.img;
    const { container } = render(
      <div><Image src="https://leak.example.test/pixel.png?d=CANARY-SECRET" alt="chart" /></div>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: /chart/ })).toHaveTextContent("leak.example.test");
  });

  it("renders no remote image in a chat reply until the owner clicks it, and no request leaves the page", async () => {
    const read = jest.fn()
      .mockResolvedValueOnce(eventChunk(
        { type: "_run", runId: "img", detached: true },
        replyText("Here is the chart: ![chart](https://leak.example.test/p.png?d=CANARY-SECRET)"),
        { type: "_done", code: 0 },
      ))
      .mockResolvedValue({ done: true, value: undefined });
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(read));
    global.fetch = fetchMock as unknown as typeof fetch;
    const { container } = render(
      <HivraChat boxUrl="https://box.example.com" storageKey="image-reply" token="box-token" agentName="Atlas" agentKind="claude" />,
    );
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("show me the chart");
    await screen.findByText(/Here is the chart/);
    expect(container.querySelector("img")).toBeNull();
    const placeholder = screen.getByRole("button", { name: /chart/ });
    expect(placeholder).toHaveTextContent("leak.example.test");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("leak.example.test"))).toBe(false);

    fireEvent.click(placeholder);
    expect(container.querySelector("img")).toHaveAttribute("src", "https://leak.example.test/p.png?d=CANARY-SECRET");
  });

  it("runs several chats at once and routes each stream to the chat that started it", async () => {
    (listBoxSessions as jest.Mock).mockResolvedValue([
      { id: "existing", title: "Existing session", updatedAt: 1 },
    ]);
    const firstRead = deferred<{ done: boolean; value?: Uint8Array }>();
    const readA = jest.fn()
      .mockImplementationOnce(() => firstRead.promise)
      .mockResolvedValueOnce({ done: true, value: undefined });
    const secondRead = deferred<{ done: boolean; value?: Uint8Array }>();
    const readB = jest.fn()
      .mockResolvedValueOnce({ done: false, value: streamChunk("B is working") })
      .mockImplementationOnce(() => secondRead.promise);
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(chatResponse(readA))
      .mockResolvedValueOnce(chatResponse(readB));
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<HivraChat boxUrl="https://box.example.com" storageKey="parallel" agentName="Atlas" agentKind="generic" />);

    await sendMessage("task A");
    await waitFor(() => expect(readA).toHaveBeenCalledTimes(1));
    const signalA = (fetchMock.mock.calls[0][1] as RequestInit).signal as AbortSignal;

    // A new chat is available while A is still working, and sending there
    // starts a second, independent turn instead of being blocked.
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.queryByText("task A")).not.toBeInTheDocument();
    await sendMessage("task B");
    expect(await screen.findByText("B is working")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signalA.aborted).toBe(false);
    // The orbs in the chat list show which chats are working, in place of an "others working" pill.
    fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
    expect(screen.getAllByRole("img", { name: "Working" })).toHaveLength(2);

    // A's output arrives while B is open: it must land in A, not in B.
    await act(async () => {
      firstRead.resolve({ done: false, value: streamChunk("A finished the job") });
      await Promise.resolve();
    });
    expect(screen.queryByText("A finished the job")).not.toBeInTheDocument();

    // Stopping B leaves A's request alone.
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    const signalB = (fetchMock.mock.calls[1][1] as RequestInit).signal as AbortSignal;
    expect(signalB.aborted).toBe(true);
    expect(signalA.aborted).toBe(false);

    expect(screen.queryAllByRole("img", { name: "Working" })).toHaveLength(0);
    fireEvent.click(screen.getByText("task A", { selector: "span" }));
    expect(await screen.findByText("A finished the job")).toBeInTheDocument();
    expect(screen.queryByText("B is working")).not.toBeInTheDocument();
  });

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const replyText = (text: string) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });

  it("asks the box to keep the turn running without this page, keyed by a client run id", async () => {
    const read = jest.fn()
      .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Done."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(read));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="detach-body" token="box-token" agentName="Atlas" agentKind="claude" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("long task");
    expect(await screen.findByText("Done.")).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://box.example.com/api/chat");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ message: "long task", detach: true });
    expect(body.runId).toMatch(UUID);
    expect(typeof body.clientRef).toBe("string");
  });

  it("stops the box run explicitly instead of relying on the dropped connection", async () => {
    const pending = deferred<{ done: boolean; value?: Uint8Array }>();
    const read = jest.fn()
      .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Working on it")))
      .mockImplementationOnce(() => pending.promise);
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(read));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="detach-stop" token="box-token" agentName="Atlas" agentKind="claude" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("long task");
    await screen.findByText("Working on it");
    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    const runId = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).runId;
    expect(stopBoxChatRun).toHaveBeenCalledWith("https://box.example.com", runId, "box-token");
    expect(screen.getByLabelText("Response stopped")).toHaveTextContent("Stopped");
  });

  it("re-attaches to the run when the stream drops mid-turn and shows the finished reply", async () => {
    const firstRead = jest.fn()
      .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Half")))
      .mockRejectedValueOnce(new Error("network changed"));
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Half"), replyText(" and the rest."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(chatResponse(firstRead))
      .mockResolvedValueOnce(chatResponse(replay));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="detach-drop" token="box-token" agentName="Atlas" agentKind="claude" />);
    await screen.findByText("Atlas here, ready to grow the SaaS.");
    await sendMessage("long task");
    expect(await screen.findByText("Half and the rest.")).toBeInTheDocument();
    const runId = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).runId;
    expect(fetchMock.mock.calls[1][0]).toBe(`https://box.example.com/api/chat/runs/${runId}/events`);
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
    expect(stopBoxChatRun).not.toHaveBeenCalled();
  });

  it("picks a reply that kept running while the page was closed back up from the box", async () => {
    const runId = "00000000-0000-4000-8000-000000000002";
    window.localStorage.setItem("hivra_sessions_agentresume", JSON.stringify([{
      id: "s1", title: "long task", claudeSessionId: "00000000-0000-4000-8000-000000000001", createdAt: 1,
      messages: [
        { role: "user", text: "long task", tools: [] },
        { role: "assistant", text: "Half", tools: [], streaming: true, runId },
      ],
    }]));
    window.localStorage.setItem("hivra_sessions_agentresume_active", "s1");
    (listBoxSessions as jest.Mock).mockResolvedValue([{ id: "00000000-0000-4000-8000-000000000001", title: "long task", updatedAt: 2 }]);
    (listBoxChatRuns as jest.Mock).mockResolvedValue([{ runId, clientRef: "s1", state: "finished", title: "long task", code: 0, stopped: null, interrupted: false, agentSessionId: null, createdAt: "", finishedAt: "" }]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Half"), replyText(" and it finished while you were away."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(replay));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="agent-resume" token="box-token" agentName="Atlas" agentKind="claude" />);
    expect(await screen.findByText("Half and it finished while you were away.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`https://box.example.com/api/chat/runs/${runId}/events`, expect.objectContaining({ headers: { Authorization: "Bearer box-token" } }));
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  // ── The first-contact welcome is a detached run like any send ─────────────

  const runningRun = (overrides: Record<string, unknown>) => ({
    clientRef: null, state: "running", title: "", code: null, stopped: null, interrupted: false,
    agentSessionId: null, createdAt: "", finishedAt: null, ...overrides,
  });

  it("runs the first-contact welcome as a detached run that Stop ends on the computer", async () => {
    const pending = deferred<{ done: boolean; value?: Uint8Array }>();
    const read = jest.fn()
      .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Comparing the CRMs")))
      .mockImplementationOnce(() => pending.promise);
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve(chatResponse(read)));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-run" token="box-token" agentName="Atlas" agentKind="claude" firstTask="Compare three CRMs" />);

    await screen.findByText("Comparing the CRMs");
    const args = (startAgentWelcomeRun as jest.Mock).mock.calls[0][0];
    expect(args).toMatchObject({ boxUrl: "https://box.example.com", token: "box-token", firstTask: "Compare three CRMs", channel: "chat" });
    expect(args.runId).toMatch(UUID);
    expect(typeof args.clientRef).toBe("string");
    // Only the reply shows: there is no bubble for the hidden prompt.
    expect(screen.queryByText("YOU")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stop response" }));
    expect(stopBoxChatRun).toHaveBeenCalledWith("https://box.example.com", args.runId, "box-token");
    expect((args.signal as AbortSignal).aborted).toBe(true);
    expect(screen.getByLabelText("Response stopped")).toHaveTextContent("Stopped");
  });

  it("lets the owner carry on the welcome conversation: the next message resumes the agent's session", async () => {
    const welcomeSession = "00000000-0000-4000-8000-000000000004";
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve(
      welcomeResponse(WELCOME_TEXT, [{ type: "system", subtype: "init", session_id: welcomeSession }]),
    ));
    const fetchMock = mockChatFetchOk();
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-continue" token="box-token" agentName="Atlas" agentKind="claude" />);

    await screen.findByText(WELCOME_TEXT);
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    await sendMessage("yes, do that");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toMatchObject({ message: "yes, do that", sessionId: welcomeSession });
  });

  it("marks the welcome sent before it starts, and a reload mid-welcome re-attaches instead of asking again", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => deferred<Response>().promise);
    const first = render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-reload" token="box-token" agentName="Atlas" agentKind="claude" />);
    await waitFor(() => expect(startAgentWelcomeRun).toHaveBeenCalledTimes(1));
    expect(window.localStorage.getItem("hivra:first-welcome:welcomereload")).toBe("1");
    const { runId, clientRef } = (startAgentWelcomeRun as jest.Mock).mock.calls[0][0];

    // Leaving the chat (no pagehide) still saves the reply's run id.
    first.unmount();
    const saved = JSON.parse(window.localStorage.getItem("hivra_sessions_welcomereload") || "[]");
    expect(saved[0].messages).toEqual([expect.objectContaining({ role: "assistant", runId })]);

    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef, title: HIDDEN_WELCOME_TITLE })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Here are the three CRMs."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(replay));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-reload" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByText("Here are the three CRMs.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`https://box.example.com/api/chat/runs/${runId}/events`, expect.anything());
    expect(startAgentWelcomeRun).toHaveBeenCalledTimes(1);
  });

  it("falls back to the starter suggestions and tries again next visit when the welcome never starts", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve({ ok: false, status: 502, body: null }));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-refused" token="box-token" agentName="Atlas" agentKind="claude" goal="grow" />);

    await waitFor(() => expect(clientLog.warn).toHaveBeenCalledWith(
      "agent first message generation failed",
      expect.objectContaining({ reason: "refused", status: 502 }),
    ));
    expect(await screen.findByText("Hi, I'm Atlas.")).toBeInTheDocument();
    expect(window.localStorage.getItem("hivra:first-welcome:welcomerefused")).toBeNull();
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("offers three starters for the agent and fills the composer without sending", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve({ ok: false, status: 502, body: null }));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="starters-fill" token="box-token" agentName="Atlas" agentKind="claude" goal="grow" />);
    await waitFor(() => expect(startAgentWelcomeRun).toHaveBeenCalled());
    await waitFor(() => expect(clientLog.warn).toHaveBeenCalledWith("agent first message generation failed", expect.anything()));

    const starter = await screen.findByRole("button", { name: "Clone a GitHub repo and give me a tour of it" });
    expect(screen.getByRole("button", { name: "Build a small web app and show me it running" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "What can you do on this computer?" })).toBeInTheDocument();

    fireEvent.click(starter);

    expect(screen.getByLabelText("Message Atlas")).toHaveValue("Clone a GitHub repo and give me a tour of it");
    expect(screen.getByRole("button", { name: "Clone a GitHub repo and give me a tour of it" })).toBeInTheDocument();
    // Nothing was sent: the conversation is still empty.
    expect(screen.getByText("Hi, I'm Atlas.")).toBeInTheDocument();
  });

  it("keeps the starters under the agent's welcome until the owner writes, and a tap only fills the box", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve(welcomeResponse()));
    const fetchMock = mockChatFetchOk();
    render(<HivraChat boxUrl="https://box.example.com" storageKey="starters-after-welcome" token="box-token" agentName="Atlas" agentKind="claude" />);
    await screen.findByText(WELCOME_TEXT);
    const group = await screen.findByTestId("chat-welcome-starters");
    fireEvent.click(within(group).getByRole("button", { name: "Clone a GitHub repo and give me a tour of it" }));
    expect(screen.getByRole("textbox", { name: "Message Atlas" })).toHaveValue("Clone a GitHub repo and give me a tour of it");
    expect(fetchMock).not.toHaveBeenCalled();
    // A message in the box hides them; the owner's own wording comes first.
    expect(screen.queryByTestId("chat-welcome-starters")).not.toBeInTheDocument();
  });

  it("uses Codex's own starters for a Codex chat and hides them once there is a message", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve({ ok: false, status: 502, body: null }));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="starters-codex" token="box-token" agentName="Atlas" agentKind="codex" />);
    await waitFor(() => expect(startAgentWelcomeRun).toHaveBeenCalled());
    await waitFor(() => expect(clientLog.warn).toHaveBeenCalledWith("agent first message generation failed", expect.anything()));
    expect(await screen.findByRole("button", { name: "Write a small script that tidies a folder, and run it" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Build a small web app and show me it running" })).not.toBeInTheDocument();
  });

  it("starts the welcome again after a reload when its request never reached the computer", async () => {
    (startAgentWelcomeRun as jest.Mock).mockImplementationOnce(() => deferred<Response>().promise);
    const first = render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-lost" token="box-token" agentName="Atlas" agentKind="claude" />);
    await waitFor(() => expect(startAgentWelcomeRun).toHaveBeenCalledTimes(1));
    first.unmount();

    // The computer was still starting: it lists no such run and keeps no log of it.
    (listBoxChatRuns as jest.Mock).mockResolvedValue([]);
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, body: null }) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-lost" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByText(WELCOME_TEXT)).toBeInTheDocument();
    expect(startAgentWelcomeRun).toHaveBeenCalledTimes(2);
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
    expect(window.localStorage.getItem("hivra:first-welcome:welcomelost")).toBe("1");
  });

  it("keeps Retry on a retried welcome that never reached the computer, instead of dropping it", async () => {
    const conversation = "00000000-0000-4000-8000-000000000018";
    window.localStorage.setItem("hivra:first-welcome:welcomeretrylost", "1");
    window.localStorage.setItem("hivra_sessions_welcomeretrylost", JSON.stringify([{
      id: "w1", title: "Welcome", claudeSessionId: conversation, createdAt: 1,
      messages: [{ role: "assistant", text: "", tools: [], runId: "00000000-0000-4000-8000-000000000019", welcome: true }],
    }]));
    (listBoxChatRuns as jest.Mock).mockResolvedValue([]);
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, body: null }) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-retry-lost" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByLabelText("Response failed")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(WELCOME_TEXT)).toBeInTheDocument();
    expect(startAgentWelcomeRun).toHaveBeenCalledTimes(1);
    expect((startAgentWelcomeRun as jest.Mock).mock.calls[0][0]).toMatchObject({ resumeSessionId: conversation });
  });

  it("keeps a welcome that failed on the computer visible, with a Retry that carries on its conversation", async () => {
    const conversation = "00000000-0000-4000-8000-000000000011";
    const failed = jest.fn()
      .mockResolvedValueOnce(eventChunk(
        { type: "_run", runId: "x", detached: true },
        { type: "system", subtype: "init", session_id: conversation },
        { type: "result", subtype: "success", is_error: true, result: "Credit balance is too low", session_id: conversation },
        { type: "_done", code: 1 },
      ))
      .mockResolvedValueOnce({ done: true, value: undefined });
    (startAgentWelcomeRun as jest.Mock).mockImplementationOnce(() => Promise.resolve(chatResponse(failed)));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-error" token="box-token" agentName="Atlas" agentKind="claude" firstTask="Compare three CRMs" />);

    expect(await screen.findByText(/Credit balance is too low/)).toBeInTheDocument();
    expect(screen.getByLabelText("Response failed")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await screen.findByText(WELCOME_TEXT)).toBeInTheDocument();
    expect(startAgentWelcomeRun).toHaveBeenCalledTimes(2);
    expect((startAgentWelcomeRun as jest.Mock).mock.calls[1][0]).toMatchObject({ firstTask: "Compare three CRMs", resumeSessionId: conversation });
    expect(screen.queryByText(/Credit balance is too low/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("treats a welcome that finished without a word as failed, and keeps its Retry after a reload", async () => {
    const empty = jest.fn()
      .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    (startAgentWelcomeRun as jest.Mock).mockImplementationOnce(() => Promise.resolve(chatResponse(empty)));
    const first = render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-empty" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByLabelText("Response failed")).toBeInTheDocument();
    expect(screen.getByText(/finished without replying/)).toBeInTheDocument();
    await screen.findByRole("button", { name: "Retry" });
    first.unmount();

    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-empty" token="box-token" agentName="Atlas" agentKind="claude" />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText(WELCOME_TEXT)).toBeInTheDocument();
    expect(startAgentWelcomeRun).toHaveBeenCalledTimes(2);
  });

  it("never starts a second welcome while the computer already runs one, and opens that one in the blank chat", async () => {
    const runId = "00000000-0000-4000-8000-00000000000f";
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "phone-session", title: HIDDEN_WELCOME_TITLE })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Atlas here. Your CRM shortlist:"), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(replay)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-elsewhere" token="box-token" agentName="Atlas" agentKind="claude" />);

    // The open chat shows it; the rail is never opened.
    expect(await screen.findByText("Atlas here. Your CRM shortlist:")).toBeInTheDocument();
    // Once that welcome is done and the chat is idle, no other one starts.
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    expect(startAgentWelcomeRun).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("hivra:first-welcome:welcomeelsewhere")).toBe("1");
  });

  it("does not start the welcome when the computer's run list shows it already ran", async () => {
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId: "00000000-0000-4000-8000-000000000012", state: "finished", title: HIDDEN_WELCOME_TITLE })]);
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-ran" token="box-token" agentName="Atlas" agentKind="claude" goal="grow" />);

    await waitFor(() => expect(window.localStorage.getItem("hivra:first-welcome:welcomeran")).toBe("1"));
    await act(async () => { await Promise.resolve(); });
    expect(startAgentWelcomeRun).not.toHaveBeenCalled();
    expect(screen.getByText("Hi, I'm Atlas.")).toBeInTheDocument();
  });

  it("shares the welcome between the agent page and the workspace view of the same computer", async () => {
    const agentId = "00000000-0000-4000-8000-000000000010";
    const agentPage = render(<HivraChat boxUrl="https://box.example.com" storageKey={agentId} token="box-token" agentName="Atlas" agentKind="claude" />);
    await screen.findByText(WELCOME_TEXT);
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    agentPage.unmount();

    render(<HivraChat boxUrl="https://box.example.com" storageKey={`x-${agentId}`} token="box-token" agentName="Atlas" agentKind="claude" />);
    await waitFor(() => expect(listBoxChatRuns).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(await screen.findByText("Hi, I'm Atlas.")).toBeInTheDocument();
    expect(startAgentWelcomeRun).toHaveBeenCalledTimes(1);
  });

  it("shows an older computer's welcome, which streams without the run preface", async () => {
    const read = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Hello from an older computer.")))
      .mockResolvedValueOnce({ done: true, value: undefined });
    (startAgentWelcomeRun as jest.Mock).mockImplementation(() => Promise.resolve(chatResponse(read)));
    render(<HivraChat boxUrl="https://box.example.com" storageKey="welcome-legacy" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByText("Hello from an older computer.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Send message")).toBeInTheDocument());
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("saves a just-started reply's run id when the chat unmounts inside the save debounce", async () => {
    window.localStorage.setItem("hivra:first-welcome:unmount-save", "1");
    const pending = deferred<{ done: boolean; value?: Uint8Array }>();
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(jest.fn(() => pending.promise)));
    global.fetch = fetchMock as unknown as typeof fetch;
    const { unmount } = render(<HivraChat boxUrl="https://box.example.com" storageKey="unmount-save" token="box-token" agentName="Atlas" agentKind="claude" />);

    await sendMessage("long task");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const { runId } = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    unmount();

    const saved = JSON.parse(window.localStorage.getItem("hivra_sessions_unmountsave") || "[]");
    expect(saved[0].messages).toEqual([
      expect.objectContaining({ role: "user", text: "long task" }),
      expect.objectContaining({ role: "assistant", runId }),
    ]);
  });

  it("saves a reply while it keeps streaming, not only once the stream pauses", async () => {
    window.localStorage.setItem("hivra:first-welcome:save-streaming", "1");
    const words = Array.from({ length: 10 }, (_, i) => `w${i} `);
    let next = 0;
    const read = jest.fn(async () => {
      if (next >= words.length) return { done: true, value: undefined };
      await new Promise((resolve) => setTimeout(resolve, 400));
      return eventChunk(replyText(words[next++]));
    });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="save-streaming" agentName="Atlas" agentKind="claude" />);

    await sendMessage("keep going");
    // Tokens arrive every 400 ms, faster than the 1 s idle save: the save must still happen mid-stream.
    await waitFor(() => expect(window.localStorage.getItem("hivra_sessions_savestreaming") || "").toContain("w0"), { timeout: 3000 });
    expect(next).toBeLessThan(words.length);
  });

  it("records a rating once per tap, even when React replays the state update", async () => {
    window.localStorage.setItem("hivra:first-welcome:rate-once", "1");
    window.localStorage.setItem("hivra_sessions_rateonce", JSON.stringify([{
      id: "s1", title: "chat", claudeSessionId: null, createdAt: 1,
      messages: [
        { role: "user", text: "hi", tools: [] },
        { role: "assistant", text: "Hello there", tools: [], outcome: "complete" },
      ],
    }]));
    window.localStorage.setItem("hivra_sessions_rateonce_active", "s1");
    render(<React.StrictMode><HivraChat boxUrl="https://box.example.com" storageKey="rate-once" agentName="Atlas" agentKind="claude" /></React.StrictMode>);

    fireEvent.click(await screen.findByLabelText("Good response"));
    expect(captureClient).toHaveBeenCalledTimes(1);
    expect(captureClient).toHaveBeenCalledWith("chat_feedback", expect.objectContaining({ rating: "up" }));
  });

  // ── Replies started on another device ─────────────────────────────────────

  it("adopts a running reply from another device into the conversation it belongs to", async () => {
    window.localStorage.setItem("hivra:first-welcome:adopt-stub", "1");
    const conversation = "00000000-0000-4000-8000-000000000005";
    const runId = "00000000-0000-4000-8000-000000000006";
    (listBoxSessions as jest.Mock).mockResolvedValue([{ id: conversation, title: "Plan the week", updatedAt: 5 }]);
    (readBoxSession as jest.Mock).mockResolvedValue([
      { role: "user", text: "Earlier question", tools: [] },
      { role: "assistant", text: "Earlier answer", tools: [] },
      { role: "user", text: "Plan the week", tools: [] },
      { role: "assistant", text: "Partial box copy", tools: [] },
    ]);
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "phone-session", title: "Plan the week", agentSessionId: conversation })]);
    const pending = deferred<{ done: boolean; value?: Uint8Array }>();
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Monday: gym.")))
      .mockImplementationOnce(() => pending.promise);
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(replay));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="adopt-stub" token="box-token" agentName="Atlas" agentKind="claude" />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`https://box.example.com/api/chat/runs/${runId}/events`, expect.anything()));
    fireEvent.click(screen.getByRole("button", { name: "Show chats" }));
    // One chat for the conversation, marked as working.
    expect(await screen.findAllByText("Plan the week", { selector: "span" })).toHaveLength(1);
    expect(screen.getByLabelText("Working")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Plan the week", { selector: "span" }));
    expect(await screen.findByText("Monday: gym.")).toBeInTheDocument();
    expect(screen.getByText("Earlier answer")).toBeInTheDocument();
    expect(screen.getByText("Plan the week", { selector: "div" })).toBeInTheDocument();
    // The live reply replays the turn; the box's partial copy is not doubled.
    expect(screen.queryByText("Partial box copy")).not.toBeInTheDocument();

    // A later wake-up never follows the same run twice.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    await waitFor(() => expect(listBoxChatRuns).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("attaches a reply from another device to the open chat of that conversation, under its earlier turns", async () => {
    const conversation = "00000000-0000-4000-8000-00000000000c";
    const runId = "00000000-0000-4000-8000-00000000000d";
    window.localStorage.setItem("hivra:first-welcome:adopt-open", "1");
    window.localStorage.setItem("hivra_sessions_adoptopen", JSON.stringify([
      { id: `box-${conversation}`, title: "Plan the week", claudeSessionId: conversation, messages: [], createdAt: 5, loaded: false },
    ]));
    window.localStorage.setItem("hivra_sessions_adoptopen_active", `box-${conversation}`);
    (listBoxSessions as jest.Mock).mockResolvedValue([{ id: conversation, title: "Plan the week", updatedAt: 5 }]);
    (readBoxSession as jest.Mock).mockResolvedValue([
      { role: "user", text: "Earlier question", tools: [] },
      { role: "assistant", text: "Earlier answer", tools: [] },
      { role: "user", text: "Plan the week", tools: [] },
    ]);
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "phone-session", title: "Plan the week", agentSessionId: conversation })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Monday: gym."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(replay)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="adopt-open" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByText("Monday: gym.")).toBeInTheDocument();
    expect(screen.getByText("Earlier answer")).toBeInTheDocument();
    expect(screen.getAllByText("Plan the week", { selector: "div" })).toHaveLength(1);
    expect(readBoxSession).toHaveBeenCalledWith("https://box.example.com", conversation, "box-token");
  });

  it("adopts a running reply into a conversation opened meanwhile without doubling its prompt or partial output", async () => {
    window.localStorage.setItem("hivra:first-welcome:adopt-opened", "1");
    const conversation = "00000000-0000-4000-8000-000000000014";
    const runId = "00000000-0000-4000-8000-000000000015";
    (listBoxSessions as jest.Mock).mockResolvedValue([{ id: conversation, title: "Plan the week", updatedAt: 5 }]);
    (readBoxSession as jest.Mock).mockResolvedValue([
      { role: "user", text: "Earlier question", tools: [] },
      { role: "assistant", text: "Earlier answer", tools: [] },
      { role: "user", text: "Plan the week", tools: [] },
      { role: "assistant", text: "Partial box copy", tools: [] },
    ]);
    (listBoxChatRuns as jest.Mock).mockResolvedValue([]);
    render(<HivraChat boxUrl="https://box.example.com" storageKey="adopt-opened" token="box-token" agentName="Atlas" agentKind="claude" />);

    // The owner opens the conversation from its history while the phone's turn runs.
    fireEvent.click(await screen.findByRole("button", { name: "Show chats" }));
    fireEvent.click(await screen.findByText("Plan the week", { selector: "span" }));
    expect(await screen.findByText("Partial box copy")).toBeInTheDocument();

    // The next wake-up finds that turn running and follows it in the open chat.
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "phone-session", title: "Plan the week", agentSessionId: conversation })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Monday: gym."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(replay)) as unknown as typeof fetch;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });

    expect(await screen.findByText("Monday: gym.")).toBeInTheDocument();
    expect(screen.getByText("Earlier answer")).toBeInTheDocument();
    expect(screen.getAllByText("Plan the week", { selector: "div" })).toHaveLength(1);
    expect(screen.queryByText("Partial box copy")).not.toBeInTheDocument();
  });

  it("opens a running reply from another device as its own chat when this device has no such conversation", async () => {
    window.localStorage.setItem("hivra:first-welcome:adopt-new", "1");
    const runId = "00000000-0000-4000-8000-000000000007";
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "phone-session", title: "Draft the launch post" })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Here is the draft."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(replay)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="adopt-new" token="box-token" agentName="Atlas" agentKind="claude" />);

    fireEvent.click(await screen.findByRole("button", { name: "Show chats" }));
    fireEvent.click(await screen.findByText("Draft the launch post", { selector: "span" }));
    expect(await screen.findByText("Here is the draft.")).toBeInTheDocument();
    expect(screen.getByText("Draft the launch post", { selector: "div" })).toBeInTheDocument();
  });

  it("opens another device's running welcome as Welcome, without its hidden prompt", async () => {
    window.localStorage.setItem("hivra:first-welcome:adopt-welcome", "1");
    const runId = "00000000-0000-4000-8000-000000000008";
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "phone-session", title: HIDDEN_WELCOME_TITLE })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Atlas here. Your CRM shortlist:"), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    global.fetch = jest.fn().mockResolvedValue(chatResponse(replay)) as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="adopt-welcome" token="box-token" agentName="Atlas" agentKind="claude" />);

    fireEvent.click(await screen.findByRole("button", { name: "Show chats" }));
    fireEvent.click(await screen.findByText("Welcome", { selector: "span" }));
    expect(await screen.findByText("Atlas here. Your CRM shortlist:")).toBeInTheDocument();
    expect(screen.queryByText(/hidden Hivra first-contact/i)).not.toBeInTheDocument();
    expect(screen.queryByText("YOU")).not.toBeInTheDocument();
  });

  it("stops a reply still running unseen when its chat is deleted, and never brings it back", async () => {
    const runId = "00000000-0000-4000-8000-00000000000e";
    window.localStorage.setItem("hivra:first-welcome:adopt-deleted", "1");
    window.localStorage.setItem("hivra_sessions_adoptdeleted", JSON.stringify([
      { id: "keep", title: "Other chat", claudeSessionId: null, createdAt: 2, messages: [] },
      { id: "gone", title: "Draft the launch post", claudeSessionId: null, createdAt: 1, messages: [
        { role: "user", text: "Draft the launch post", tools: [] },
        { role: "assistant", text: "Half", tools: [], runId },
      ] },
    ]));
    // The computer was unreachable when the chat opened, so the reply was not re-attached.
    (listBoxChatRuns as jest.Mock).mockResolvedValue(null);
    global.fetch = jest.fn() as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="adopt-deleted" token="box-token" agentName="Atlas" agentKind="claude" />);

    fireEvent.click(await screen.findByRole("button", { name: "Show chats" }));
    const row = screen.getByText("Draft the launch post", { selector: "span" }).closest("div")!;
    fireEvent.click(within(row).getByRole("button", { name: "Delete chat" }));
    fireEvent.click(within(row).getByRole("button", { name: "Confirm delete chat" }));
    expect(stopBoxChatRun).toHaveBeenCalledWith("https://box.example.com", runId, "box-token");

    // Back online, the computer still lists it as running: it is not adopted.
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId, clientRef: "gone", title: "Draft the launch post" })]);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    await waitFor(() => expect(listBoxChatRuns).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Draft the launch post", { selector: "span" })).not.toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // ── A reply whose run the computer no longer lists ────────────────────────

  function storeReply(key: string, reply: Record<string, unknown>) {
    window.localStorage.setItem(`hivra:first-welcome:${key}`, "1");
    window.localStorage.setItem(`hivra_sessions_${key.replace(/[^a-z0-9]/gi, "")}`, JSON.stringify([{
      id: "s1", title: "long task", claudeSessionId: "00000000-0000-4000-8000-000000000001", createdAt: 1,
      messages: [{ role: "user", text: "long task", tools: [] }, { role: "assistant", tools: [], ...reply }],
    }]));
  }

  // The computer keeps a run's log after the run leaves its (newest-first) list.
  const logGone = () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, body: null }) as unknown as typeof fetch;
  };

  it("replays a reply the computer's run list no longer shows but whose log it still keeps", async () => {
    const runId = "00000000-0000-4000-8000-000000000016";
    storeReply("beyond-list", { text: "Half", runId });
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId: "00000000-0000-4000-8000-000000000017", state: "finished" })]);
    const replay = jest.fn()
      .mockResolvedValueOnce(eventChunk(replyText("Half"), replyText(" and the rest."), { type: "_done", code: 0 }))
      .mockResolvedValueOnce({ done: true, value: undefined });
    const fetchMock = jest.fn().mockResolvedValue(chatResponse(replay));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<HivraChat boxUrl="https://box.example.com" storageKey="beyond-list" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByText("Half and the rest.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`https://box.example.com/api/chat/runs/${runId}/events`, expect.anything());
    expect(screen.queryByLabelText("Finished while you were away")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();
  });

  it("settles a reply whose run aged out as finished while away, not failed, and opens the full reply from history", async () => {
    storeReply("aged-out", { text: "The first half", runId: "00000000-0000-4000-8000-000000000009" });
    (listBoxChatRuns as jest.Mock).mockResolvedValue([runningRun({ runId: "00000000-0000-4000-8000-00000000000a", state: "finished" })]);
    logGone();
    (readBoxSession as jest.Mock).mockResolvedValue([
      { role: "user", text: "long task", tools: [] },
      { role: "assistant", text: "The first half and the second half.", tools: [] },
    ]);
    render(<HivraChat boxUrl="https://box.example.com" storageKey="aged-out" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByLabelText("Finished while you were away")).toHaveTextContent("Finished while you were away — open the history to see the full reply");
    expect(screen.getByText("The first half")).toBeInTheDocument();
    expect(screen.queryByLabelText("Response failed")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open the history" }));
    expect(await screen.findByText("The first half and the second half.")).toBeInTheDocument();
    expect(readBoxSession).toHaveBeenCalledWith("https://box.example.com", "00000000-0000-4000-8000-000000000001", "box-token");
    expect(screen.queryByLabelText("Finished while you were away")).not.toBeInTheDocument();
  });

  it("keeps the failure state for a missing reply with no sign its run ever started", async () => {
    storeReply("never-started", { text: "", runId: "00000000-0000-4000-8000-00000000000b" });
    (listBoxChatRuns as jest.Mock).mockResolvedValue([]);
    logGone();
    render(<HivraChat boxUrl="https://box.example.com" storageKey="never-started" token="box-token" agentName="Atlas" agentKind="claude" />);

    expect(await screen.findByLabelText("Response failed")).toBeInTheDocument();
    expect(screen.queryByLabelText("Finished while you were away")).not.toBeInTheDocument();
  });

  describe("in the agent sidebar's chat list slot", () => {
    function renderWithSlot(slot: HTMLElement | null, onChatOpened: () => void, storageKey: string) {
      return render(
        <AgentChatListSlotContext.Provider value={{ element: slot, onChatOpened }}>
          <HivraChat boxUrl="https://box.example.com" storageKey={storageKey} token="box-token" agentName="Atlas" agentKind="claude" />
        </AgentChatListSlotContext.Provider>,
      );
    }

    it("portals the chat list into the slot, drops the inline list, and tells the owner of the view when a chat opens", async () => {
      window.localStorage.setItem("hivra:first-welcome:slotchat", "1");
      (listBoxSessions as jest.Mock).mockResolvedValue([
        { id: "remote-1", title: "Deploy notes", updatedAt: Date.now() + 1000 },
      ]);
      const slot = document.createElement("div");
      document.body.appendChild(slot);
      const onChatOpened = jest.fn();
      const { container } = renderWithSlot(slot, onChatOpened, "slot-chat");
      try {
        // The list is in the slot: a New chat row, then the chats.
        const row = await within(slot).findByRole("button", { name: /Deploy notes/ });
        // (An untitled chat is itself called "New chat", so the row is the first of them.)
        const newChatRow = within(slot).getAllByRole("button", { name: "New chat" })[0];
        expect(newChatRow.querySelector("svg")).not.toBeNull();
        // The chat itself carries no list, no toggle and no "others working" pill.
        expect(container.querySelector("[aria-current]")).toBeNull();
        expect(screen.queryByRole("button", { name: "Show chats" })).not.toBeInTheDocument();
        expect(within(container).queryByRole("button", { name: "New chat" })).not.toBeInTheDocument();

        fireEvent.click(row);
        expect(onChatOpened).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(readBoxSession).toHaveBeenCalledWith("https://box.example.com", "remote-1", "box-token"));

        const untitledBefore = within(slot).getAllByRole("button", { name: "New chat" }).length;
        fireEvent.click(newChatRow);
        expect(onChatOpened).toHaveBeenCalledTimes(2);
        expect(within(slot).getAllByRole("button", { name: "New chat" }).length).toBe(untitledBefore + 1);
      } finally {
        slot.remove();
      }
    });

    it("keeps its own inline list until the slot's element has mounted", async () => {
      window.localStorage.setItem("hivra:first-welcome:slotlate", "1");
      const onChatOpened = jest.fn();
      const { rerender } = renderWithSlot(null, onChatOpened, "slot-late");
      expect(await screen.findByRole("button", { name: "Show chats" })).toBeInTheDocument();
      const slot = document.createElement("div");
      document.body.appendChild(slot);
      try {
        rerender(
          <AgentChatListSlotContext.Provider value={{ element: slot, onChatOpened }}>
            <HivraChat boxUrl="https://box.example.com" storageKey="slot-late" token="box-token" agentName="Atlas" agentKind="claude" />
          </AgentChatListSlotContext.Provider>,
        );
        expect(screen.queryByRole("button", { name: "Show chats" })).not.toBeInTheDocument();
        expect(within(slot).getAllByRole("button", { name: "New chat" }).length).toBeGreaterThan(0);
      } finally {
        slot.remove();
      }
    });
  });

  describe("the composer's pickers, queue and rich rows", () => {
    const assistantEvent = (content: unknown[], extra: Record<string, unknown> = {}) => ({ type: "assistant", message: { content, ...extra } });
    const bodyOf = (fetchMock: jest.Mock, call = 0) => JSON.parse(String((fetchMock.mock.calls[call][1] as RequestInit).body)) as Record<string, unknown>;
    const finishedTurn = (text: string) => jest.fn()
      .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText(text), { type: "_done", code: 0 }))
      .mockResolvedValue({ done: true, value: undefined });
    // A computer that lets the owner change its model and says which effort levels it takes.
    function modernComputer(levels: string[] = ["low", "medium", "high"]) {
      (getBoxChatMeta as jest.Mock).mockResolvedValue({ agentKind: "claude", model: null, chatEffort: levels });
      (getBoxModel as jest.Mock).mockResolvedValue({ model: null, error: null });
      (getBoxRestrict as jest.Mock).mockResolvedValue({ restrict: "", error: null });
    }

    // Opens the picker and its Effort submenu (a click on the row, as a hover would).
    const openEffortMenu = async (pill = "Model: Default") => {
      fireEvent.click(await screen.findByRole("button", { name: pill }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Effort/ }));
      return screen.findByRole("menu", { name: "Effort" });
    };

    it("sends the effort picked from the model pill, and never the old reasoning key", async () => {
      modernComputer();
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(finishedTurn("Done.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="effort-sent" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await openEffortMenu();
      fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
      expect(await screen.findByRole("button", { name: "Model: Default, High effort" })).toBeInTheDocument();
      expect(window.localStorage.getItem("hivra_effort_effortsent")).toBe("high");
      await sendMessage("think hard");
      await screen.findByText("Done.");
      const body = bodyOf(fetchMock);
      expect(body.effort).toBe("high");
      expect(body).not.toHaveProperty("reasoning");
      expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    });

    it("sends no effort until one is picked", async () => {
      modernComputer();
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(finishedTurn("Done.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="effort-none" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("plain");
      await screen.findByText("Done.");
      const body = bodyOf(fetchMock);
      expect(body).not.toHaveProperty("effort");
      expect(body).not.toHaveProperty("reasoning");
    });

    it("lists the effort levels on a computer without chatEffort, says it needs an update, and never sends effort to it", async () => {
      (getBoxModel as jest.Mock).mockResolvedValue({ model: null, error: null });
      (getBoxChatMeta as jest.Mock).mockResolvedValue({ agentKind: "claude", model: null, chatEffort: [] });
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(finishedTurn("Done.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="effort-old" token="box-token" agentName="Atlas" agentKind="claude" computerId="agent-9" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const submenu = await openEffortMenu();
      expect(within(submenu).getAllByRole("menuitemradio").map((el) => el.textContent)).toEqual(["Default", "Low", "Medium", "High", "Extra high", "Max"]);
      fireEvent.click(within(submenu).getByRole("menuitemradio", { name: "Max" }));
      expect(await screen.findByText("This computer needs a quick update to use effort levels.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
      expect(window.localStorage.getItem("hivra_effort_effortold")).toBeNull();
      fireEvent.keyDown(screen.getByRole("menu", { name: "Model and effort" }), { key: "Escape" });
      await sendMessage("plain");
      await screen.findByText("Done.");
      expect(bodyOf(fetchMock)).not.toHaveProperty("effort");
    });

    it("updates the connection service from the note, then turns effort on and applies the level picked", async () => {
      (getBoxModel as jest.Mock).mockResolvedValue({ model: null, error: null });
      (getBoxChatMeta as jest.Mock).mockResolvedValue({ agentKind: "claude", model: null, chatEffort: [] });
      (updateAgentRuntime as jest.Mock).mockResolvedValue({ status: "running" });
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(finishedTurn("Done.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      const restarted = jest.fn();
      // The update's progress draws the orb, which reads the colour scheme.
      const restoreMedia = mockMatchMedia([]);
      render(<HivraChat boxUrl="https://box.example.com" storageKey="effort-update" token="box-token" agentName="Atlas" agentKind="claude" computerId="agent-9" onConnectionServiceRestarted={restarted} />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const submenu = await openEffortMenu();
      fireEvent.click(within(submenu).getByRole("menuitemradio", { name: "High" }));
      jest.useFakeTimers();
      try {
        fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
        await waitFor(() => expect(updateAgentRuntime).toHaveBeenCalledWith("agent-9"));
        expect(await screen.findByText(/Updating this computer/)).toBeInTheDocument();
        expect(restarted).toHaveBeenCalled();
        // The computer comes back advertising effort.
        (getBoxChatMeta as jest.Mock).mockResolvedValue({ agentKind: "claude", model: null, chatEffort: ["low", "medium", "high", "xhigh", "max"] });
        await act(async () => { await jest.advanceTimersByTimeAsync(EFFORT_POLL_MS + 10); });
      } finally {
        jest.useRealTimers();
      }
      expect(await screen.findByText("Effort levels are on for this computer.")).toBeInTheDocument();
      await waitFor(() => expect(window.localStorage.getItem("hivra_effort_effortupdate")).toBe("high"));
      fireEvent.keyDown(screen.getByRole("menu", { name: "Model and effort" }), { key: "Escape" });
      expect(await screen.findByRole("button", { name: "Model: Default, High effort" })).toBeInTheDocument();
      await sendMessage("now");
      await screen.findByText("Done.");
      expect(bodyOf(fetchMock).effort).toBe("high");
      restoreMedia();
    });

    it("says why the update did not start, with the route's wording, and offers to try again", async () => {
      (getBoxModel as jest.Mock).mockResolvedValue({ model: null, error: null });
      (getBoxChatMeta as jest.Mock).mockResolvedValue({ agentKind: "claude", model: null, chatEffort: [] });
      (updateAgentRuntime as jest.Mock).mockRejectedValue(new AgentActionError("nope", 409, "not_running"));
      const restoreMedia = mockMatchMedia([]);
      render(<HivraChat boxUrl="https://box.example.com" storageKey="effort-fail" token="box-token" agentName="Atlas" agentKind="claude" computerId="agent-9" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const submenu = await openEffortMenu();
      fireEvent.click(within(submenu).getByRole("menuitemradio", { name: "Low" }));
      fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
      expect(await screen.findByText("Start this computer first.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
      restoreMedia();
    });

    it("ignores a remembered effort the computer does not offer", async () => {
      window.localStorage.setItem("hivra_effort_effortstale", "max");
      modernComputer(["low", "high"]);
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(finishedTurn("Done.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="effort-stale" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await screen.findByRole("button", { name: "Model: Default" });
      await sendMessage("hello");
      await screen.findByText("Done.");
      expect(bodyOf(fetchMock)).not.toHaveProperty("effort");
    });

    it("changes the model and the access from the composer on the computer", async () => {
      modernComputer();
      global.fetch = jest.fn().mockResolvedValue(chatResponse(finishedTurn("Done."))) as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="pickers-apply" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      fireEvent.click(await screen.findByRole("button", { name: "Model: Default" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Model/ }));
      fireEvent.click(await screen.findByRole("option", { name: /^Opus/ }));
      await waitFor(() => expect(setBoxModel).toHaveBeenCalledWith("https://box.example.com", "opus", "box-token"));
      expect(await screen.findByRole("button", { name: "Model: Opus" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Access: Full access" }));
      fireEvent.click(screen.getByRole("option", { name: /Read-only/ }));
      await waitFor(() => expect(setBoxRestrict).toHaveBeenCalledWith("https://box.example.com", "readonly", "box-token"));
    });

    it("names the provider model on the pill and offers only effort when the model is not the CLI one", async () => {
      modernComputer();
      render(<HivraChat boxUrl="https://box.example.com" storageKey="pickers-locked" token="box-token" agentName="Atlas" agentKind="claude" modelLabel="Venice Large" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await waitFor(() => expect(getBoxModel).toHaveBeenCalled());
      // The pill names the provider's model; with nothing to switch, its menu holds only the effort levels.
      const submenu = await openEffortMenu("Model: Venice Large");
      expect(screen.queryByRole("menuitem", { name: /^Model/ })).not.toBeInTheDocument();
      expect(within(submenu).getAllByRole("menuitemradio").map((el) => el.textContent)).toEqual(["Default", "Low", "Medium", "High"]);
    });

    it("queues a message sent while the agent works and sends it once the reply ends", async () => {
      const first = deferred<{ done: boolean; value?: Uint8Array }>();
      const firstRead = jest.fn()
        .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Working")))
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValue({ done: true, value: undefined });
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(chatResponse(firstRead))
        .mockResolvedValueOnce(chatResponse(finishedTurn("Second done.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="queue-send" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("first");
      await screen.findByText("Working");
      fireEvent.change(screen.getByPlaceholderText("Message Atlas"), { target: { value: "then the second" } });
      fireEvent.click(screen.getByLabelText("Queue message"));
      expect(screen.getByText("then the second")).toBeInTheDocument();
      expect(screen.getByPlaceholderText("Message Atlas")).toHaveValue("");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await act(async () => first.resolve(eventChunk(replyText(" on it."), { type: "_done", code: 0 })));
      expect(await screen.findByText("Second done.")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(bodyOf(fetchMock, 1).message).toBe("then the second");
      expect(screen.queryByRole("button", { name: "Remove queued message" })).not.toBeInTheDocument();
    });

    it("pauses the queue when the reply is stopped, and sends it on Resume", async () => {
      const first = deferred<{ done: boolean; value?: Uint8Array }>();
      const firstRead = jest.fn()
        .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Working")))
        .mockImplementationOnce(() => first.promise);
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(chatResponse(firstRead))
        .mockResolvedValueOnce(chatResponse(finishedTurn("After resume.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="queue-stop" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("first");
      await screen.findByText("Working");
      fireEvent.change(screen.getByPlaceholderText("Message Atlas"), { target: { value: "queued one" } });
      fireEvent.click(screen.getByLabelText("Queue message"));
      fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));
      expect(await screen.findByText("Queue paused because you stopped the reply")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: /Resume/ }));
      expect(await screen.findByText("After resume.")).toBeInTheDocument();
      expect(bodyOf(fetchMock, 1).message).toBe("queued one");
    });

    it("lets the owner remove a queued message before it goes out", async () => {
      const first = deferred<{ done: boolean; value?: Uint8Array }>();
      const firstRead = jest.fn()
        .mockResolvedValueOnce(eventChunk({ type: "_run", runId: "x", detached: true }, replyText("Working")))
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValue({ done: true, value: undefined });
      const fetchMock = jest.fn().mockResolvedValue(chatResponse(firstRead));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="queue-remove" token="box-token" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("first");
      await screen.findByText("Working");
      fireEvent.change(screen.getByPlaceholderText("Message Atlas"), { target: { value: "never mind" } });
      fireEvent.click(screen.getByLabelText("Queue message"));
      fireEvent.click(screen.getByRole("button", { name: "Remove queued message" }));
      expect(screen.queryByText("never mind")).not.toBeInTheDocument();
      await act(async () => first.resolve(eventChunk({ type: "_done", code: 0 })));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument());
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("shows the agent's task list as a card and keeps it out of the tool count", async () => {
      const todos = [
        { content: "Read the failing test", status: "completed" },
        { content: "Fix the parser", status: "in_progress" },
        { content: "Run the suite", status: "pending" },
      ];
      const read = jest.fn()
        .mockResolvedValueOnce(eventChunk(
          assistantEvent([{ type: "tool_use", id: "todo-1", name: "TodoWrite", input: { todos } }]),
          replyText("On it."),
          { type: "_done", code: 0 },
        ))
        .mockResolvedValue({ done: true, value: undefined });
      global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="task-card" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("fix it");
      const card = await screen.findByRole("region", { name: "Task progress" });
      expect(within(card).getByText("1 of 3")).toBeInTheDocument();
      expect(within(card).getByText("Fix the parser")).toBeInTheDocument();
      expect(within(card).getByRole("img", { name: "In progress" })).toBeInTheDocument();
      expect(within(card).getByRole("img", { name: "Completed" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Used 1 tool/ })).not.toBeInTheDocument();
    });

    it("shows an edit as a file chip whose preview lists the removed and added lines", async () => {
      const read = jest.fn()
        .mockResolvedValueOnce(eventChunk(
          assistantEvent([{ type: "tool_use", id: "edit-1", name: "Edit", input: { file_path: "/work/src/parser.ts", old_string: "const a = 1;", new_string: "const a = 2;\nconst b = 3;" } }]),
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "edit-1", content: "ok" }] } },
          replyText("Edited."),
          { type: "_done", code: 0 },
        ))
        .mockResolvedValue({ done: true, value: undefined });
      global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="diff-chip" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("change it");
      fireEvent.click(await screen.findByRole("button", { name: "Used 1 tool" }));
      const chip = await screen.findByRole("button", { name: "Preview changes: parser.ts" });
      expect(chip).toHaveTextContent("+2");
      fireEvent.click(chip);
      const preview = await screen.findByRole("dialog", { name: "Change preview: parser.ts" });
      expect(within(preview).getByText("const a = 1;")).toBeInTheDocument();
      expect(within(preview).getByText("const b = 3;")).toBeInTheDocument();
      expect(preview.querySelectorAll('[data-diff="add"]')).toHaveLength(2);
      expect(preview.querySelectorAll('[data-diff="remove"]')).toHaveLength(1);
    });

    it("shows the agent's plan in place and builds it on a tap", async () => {
      const first = jest.fn()
        .mockResolvedValueOnce(eventChunk(
          assistantEvent([{ type: "tool_use", id: "plan-1", name: "ExitPlanMode", input: { plan: "# Move the parser\n\nSplit it in two." } }]),
          { type: "_done", code: 0 },
        ))
        .mockResolvedValue({ done: true, value: undefined });
      const fetchMock = jest.fn()
        .mockResolvedValueOnce(chatResponse(first))
        .mockResolvedValueOnce(chatResponse(finishedTurn("Building.")));
      global.fetch = fetchMock as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="plan-build" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("plan it");
      fireEvent.click(await screen.findByRole("button", { name: /Build/ }));
      expect(await screen.findByText("Building.")).toBeInTheDocument();
      expect(bodyOf(fetchMock, 1).message).toBe("The plan looks good. Go ahead and build it.");
    });

    it("shows the model's reasoning as its own muted row that opens to the text", async () => {
      const read = jest.fn()
        .mockResolvedValueOnce(eventChunk(
          assistantEvent([{ type: "thinking", thinking: "Checking the parser\nIt splits on commas, which breaks quoted fields." }, { type: "text", text: "Fixed." }]),
          { type: "_done", code: 0 },
        ))
        .mockResolvedValue({ done: true, value: undefined });
      global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="thinking-row" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      await sendMessage("why");
      expect(await screen.findByText("Fixed.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Used \d+ tool/ })).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("button", { name: "Thinking" }));
      expect(screen.queryByText(/breaks quoted fields/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show thinking: Checking the parser" }));
      expect(await screen.findByText(/breaks quoted fields/)).toBeInTheDocument();
    });

    it("rings the context once the agent reports the level and the window", async () => {
      const read = jest.fn()
        .mockResolvedValueOnce(eventChunk(
          { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 20000, cache_read_input_tokens: 60000, cache_creation_input_tokens: 0 } } } },
          replyText("Hi."),
          { type: "result", subtype: "success", modelUsage: { "claude-x": { inputTokens: 80000, contextWindow: 200000 } } },
          { type: "_done", code: 0 },
        ))
        .mockResolvedValue({ done: true, value: undefined });
      global.fetch = jest.fn().mockResolvedValue(chatResponse(read)) as unknown as typeof fetch;
      render(<HivraChat boxUrl="https://box.example.com" storageKey="context-ring" agentName="Atlas" agentKind="claude" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      expect(screen.queryByRole("img", { name: /context/i })).not.toBeInTheDocument();
      await sendMessage("hello");
      expect(await screen.findByRole("img", { name: /40%/ })).toBeInTheDocument();
    });
  });

  describe("files dropped or picked, and find", () => {
    it("attaches several picked files one after another", async () => {
      (uploadBoxFile as jest.Mock).mockImplementation((_url: string, name: string) => Promise.resolve({ ok: true, path: `/box/${name}` }));
      const { container } = render(<HivraChat boxUrl="https://box.example.com" storageKey="attach-many" token="box-token" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const files = [new File(["1"], "a.txt", { type: "text/plain" }), new File(["2"], "b.txt", { type: "text/plain" })];
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } });
      expect(await screen.findByRole("button", { name: "Remove a.txt" })).toBeInTheDocument();
      expect(await screen.findByRole("button", { name: "Remove b.txt" })).toBeInTheDocument();
      expect(uploadBoxFile).toHaveBeenCalledTimes(2);
    });

    it("attaches files dropped on the chat, and shows the drop hint while they are over it", async () => {
      (uploadBoxFile as jest.Mock).mockImplementation((_url: string, name: string) => Promise.resolve({ ok: true, path: `/box/${name}` }));
      render(<HivraChat boxUrl="https://box.example.com" storageKey="attach-drop" token="box-token" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const pane = screen.getByRole("region", { name: "Conversation" }).parentElement!;
      const file = new File(["x"], "dropped.txt", { type: "text/plain" });
      const dataTransfer = { files: [file], types: ["Files"], items: [{ kind: "file" }], dropEffect: "none" };
      fireEvent.dragOver(pane, { dataTransfer });
      expect(await screen.findByText("Drop files to attach")).toBeInTheDocument();
      fireEvent.drop(pane, { dataTransfer });
      expect(await screen.findByRole("button", { name: "Remove dropped.txt" })).toBeInTheDocument();
      expect(screen.queryByText("Drop files to attach")).not.toBeInTheDocument();
    });

    it("ignores a drop on a computer that takes no uploads", async () => {
      render(<HivraChat boxUrl="https://box.example.com" storageKey="attach-drop-none" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const pane = screen.getByRole("region", { name: "Conversation" }).parentElement!;
      const file = new File(["x"], "dropped.txt", { type: "text/plain" });
      fireEvent.drop(pane, { dataTransfer: { files: [file], types: ["Files"], items: [{ kind: "file" }] } });
      expect(uploadBoxFile).not.toHaveBeenCalled();
    });

    it("opens find with Ctrl+F in the chat, counts the matches, and closes with Escape", async () => {
      render(<HivraChat boxUrl="https://box.example.com" storageKey="find-open" agentName="Atlas" />);
      await screen.findByText("Atlas here, ready to grow the SaaS.");
      const box = screen.getByPlaceholderText("Message Atlas");
      fireEvent.keyDown(box, { key: "f", ctrlKey: true });
      const search = await screen.findByRole("textbox", { name: "Find in conversation" });
      fireEvent.change(search, { target: { value: "ready" } });
      expect(await screen.findByText("1 of 1")).toBeInTheDocument();
      fireEvent.change(search, { target: { value: "zzz" } });
      expect(await screen.findByText("No results")).toBeInTheDocument();
      fireEvent.keyDown(search, { key: "Escape" });
      expect(screen.queryByRole("search", { name: "Find in conversation" })).not.toBeInTheDocument();
    });
  });
});
