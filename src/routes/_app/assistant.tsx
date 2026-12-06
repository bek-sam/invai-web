import type { MarketRecommendation } from "@invai/contracts";
import { Badge, Button, cn, Textarea } from "@invai/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import {
  ArrowUp,
  BarChart3,
  CalendarClock,
  Check,
  Copy,
  Loader2,
  Megaphone,
  MessageSquarePlus,
  Sparkles,
  Square,
  Tag,
  TrendingUp,
  Truck,
} from "lucide-react";
import { type ComponentType, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AssistantAnswer } from "../../components/assistant-answer";
import { RecommendationCard } from "../../components/market/recommendation-card";
import { SampleDataBadge } from "../../components/market/sample-data-badge";
import { ErrorState } from "../../components/states";
import { errorMessage } from "../../lib/errors";
import { client, orpc } from "../../lib/rpc";

export const Route = createFileRoute("/_app/assistant")({
  component: AssistantPage,
});

/**
 * Maps the assistant stream's `error` event (B-262) to a plain-language, translated line.
 * Codes come from `invai-backend/src/modules/ai/service.ts:1320-1327`. `credits_exhausted`
 * reuses the exact wording the billing screens already show for that same backend code
 * (`upgrade.limit.aiCredits`), so the shop sees one consistent message everywhere. A missing or
 * unknown code (including `rate_limited`, which the service doesn't send today) keeps the
 * server's own English text, same as before this mapping existed.
 */
export function assistantErrorMessage(
  t: TFunction,
  code: string | undefined,
  message: string,
): string {
  switch (code) {
    case "spend_cap":
      return t(
        "assistant.error.spendCap",
        "Today's AI limit has been reached. Try again tomorrow.",
      );
    case "credits_exhausted":
      return t(
        "upgrade.limit.aiCredits",
        "This month's AI credits are used up. Buy a credit pack or upgrade your plan to keep using AI.",
      );
    case "refusal":
    case "internal":
      return t("assistant.error.cantAnswer", "I couldn't answer that. Try again.");
    default:
      return message;
  }
}

interface ToolStep {
  name: string;
  label: string;
  done: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools: ToolStep[];
  error?: string;
  streaming?: boolean;
  /** True when any tool result behind this message rested on a mock source (spec AC3, AC30). */
  mock?: boolean;
  /** Recommendation ids shown by this message's tool results (spec AC33), newest turn first. */
  recommendationIds?: string[];
}

type Starter = { text: string; icon: ComponentType<{ className?: string }> };

function isToday(iso: string): boolean {
  const d = new Date(iso);
  const now = new Date();
  return d.toDateString() === now.toDateString();
}

/** The brand mark used for the assistant: a gradient circle with sparkles. */
function AssistantMark({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-primary/60 text-primary-foreground shadow-sm",
        size === "sm" && "size-7",
        size === "md" && "size-9",
        size === "lg" && "size-14",
      )}
    >
      <Sparkles className={size === "lg" ? "size-7" : "size-4"} />
    </span>
  );
}

function ThinkingDots({ label }: { label: string }) {
  return (
    <span className="flex items-center gap-2 py-1 text-sm text-muted-foreground" role="status">
      <span className="flex gap-1">
        {[0, 150, 300].map((d) => (
          <span
            key={d}
            className="size-1.5 animate-bounce rounded-full bg-primary/70"
            style={{ animationDelay: `${d}ms` }}
          />
        ))}
      </span>
      {label}
    </span>
  );
}

function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? t("assistant.copied", "Copied") : t("assistant.copy", "Copy")}
    </button>
  );
}

function AssistantPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [conversationId, setConversationId] = useState<string | undefined>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [recommendationsById, setRecommendationsById] = useState<
    Record<string, MarketRecommendation>
  >({});
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const conversations = useQuery(
    orpc.ai.assistant.conversations.queryOptions({ input: { limit: 30 }, retry: false }),
  );
  const credits = useQuery(orpc.ai.credits.balance.queryOptions({ input: {}, retry: false }));

  // Follow the answer as it streams in.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && messages.length > 0) el.scrollTo({ top: el.scrollHeight });
  }, [messages]);

  // Grow the composer with its text, up to its max height.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text changes
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [input]);

  const starters: Starter[] = [
    { text: t("assistant.starter.review", "Give me a weekly business review"), icon: BarChart3 },
    { text: t("assistant.starter.ads", "Are my ads paying off?"), icon: Megaphone },
    {
      text: t("assistant.starter.designs", "Which designs are rising or falling?"),
      icon: TrendingUp,
    },
    { text: t("assistant.starter.shipping", "Am I shipping on time?"), icon: Truck },
    // Market signals starters (spec "User flow" step 1, AC2), alongside the wave 17 starters.
    {
      text: t("assistant.starter.marketTrend", "Which of my designs are trending?"),
      icon: Sparkles,
    },
    { text: t("assistant.starter.marketPrice", "Am I priced right on Amazon?"), icon: Tag },
    {
      text: t("assistant.starter.marketSeason", "When should I get ready for the holidays?"),
      icon: CalendarClock,
    },
  ];

  // Fetches the full recommendation records (band, params, vote, mock) for ids carried on a
  // stream event or a stored message, so vote cards render the fixed action copy and survive a
  // conversation reload (AC33). Recommendation list/vote need `finance.read`; a caller without it
  // never sees a market question in the first place, so this never fires for a designer.
  async function hydrateRecommendations(ids: string[]) {
    if (ids.length === 0) return;
    try {
      const res = await client.market.recommendations.list({ ids, limit: ids.length });
      setRecommendationsById((prev) => {
        const next = { ...prev };
        for (const r of res.items) next[r.id] = r;
        return next;
      });
    } catch {
      // Best-effort: the card still renders the answer text without vote cards.
    }
  }

  function newChat() {
    abortRef.current?.abort();
    setConversationId(undefined);
    setMessages([]);
    inputRef.current?.focus();
  }

  async function openConversation(id: string) {
    if (streaming) return;
    try {
      const c = await client.ai.assistant.conversation({ id });
      setConversationId(c.id);
      setMessages(
        c.messages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          tools: [],
          mock: m.mock,
          recommendationIds: m.recommendations?.map((r) => r.id),
        })),
      );
      void hydrateRecommendations(
        c.messages.flatMap((m) => m.recommendations?.map((r) => r.id) ?? []),
      );
    } catch (e) {
      setMessages([{ id: "err", role: "assistant", text: "", tools: [], error: errorMessage(e) }]);
    }
  }

  async function ask(text: string) {
    const message = text.trim();
    if (!message || streaming) return;
    setInput("");
    const assistantId = `a-${Date.now()}`;
    setMessages((m) => [
      ...m,
      { id: `u-${Date.now()}`, role: "user", text: message, tools: [] },
      { id: assistantId, role: "assistant", text: "", tools: [], streaming: true },
    ]);
    setStreaming(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const patch = (fn: (m: ChatMessage) => ChatMessage) =>
      setMessages((ms) => ms.map((m) => (m.id === assistantId ? fn(m) : m)));
    try {
      const stream = await client.ai.assistant.ask(
        { message, conversationId },
        { signal: controller.signal },
      );
      for await (const ev of stream) {
        if (ev.type === "start") setConversationId(ev.conversationId);
        else if (ev.type === "text_delta") patch((m) => ({ ...m, text: m.text + ev.text }));
        else if (ev.type === "tool_call")
          patch((m) => ({
            ...m,
            tools: [
              ...m.tools,
              {
                name: ev.name,
                label: t(`assistant.tool.${ev.name}`, ev.name.replace(/_/g, " ")),
                done: false,
              },
            ],
          }));
        else if (ev.type === "tool_result") {
          const newIds = ev.recommendations?.map((r) => r.id) ?? [];
          patch((m) => {
            const idx = m.tools.findIndex((s) => s.name === ev.name && !s.done);
            const tools = m.tools.map((s, i) => (i === idx ? { ...s, done: true } : s));
            return {
              ...m,
              tools,
              mock: m.mock || ev.mock === true,
              recommendationIds: [...new Set([...(m.recommendationIds ?? []), ...newIds])],
            };
          });
          void hydrateRecommendations(newIds);
        } else if (ev.type === "error")
          patch((m) => ({ ...m, error: assistantErrorMessage(t, ev.code, ev.message) }));
        else if (ev.type === "done") setConversationId(ev.conversationId);
      }
    } catch (e) {
      if (!controller.signal.aborted) patch((m) => ({ ...m, error: errorMessage(e) }));
    } finally {
      patch((m) => ({
        ...m,
        streaming: false,
        tools: m.tools.map((s) => ({ ...s, done: true })),
      }));
      setStreaming(false);
      abortRef.current = null;
      void queryClient.invalidateQueries({ queryKey: orpc.ai.assistant.conversations.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.ai.credits.key() });
    }
  }

  const items = conversations.data?.items ?? [];
  const groups = [
    { label: t("assistant.today", "Today"), items: items.filter((c) => isToday(c.updatedAt)) },
    { label: t("assistant.earlier", "Earlier"), items: items.filter((c) => !isToday(c.updatedAt)) },
  ].filter((g) => g.items.length > 0);

  return (
    <div className="mx-auto flex h-[calc(100dvh-5.5rem)] w-full max-w-7xl gap-4 sm:h-[calc(100dvh-8rem)]">
      <aside className="hidden w-64 shrink-0 flex-col gap-3 rounded-xl border border-border bg-card p-3 lg:flex">
        <Button onClick={newChat} className="w-full justify-start">
          <MessageSquarePlus />
          {t("assistant.new", "New chat")}
        </Button>
        <div className="-mx-1 flex-1 overflow-y-auto px-1">
          {conversations.isError ? (
            <ErrorState error={conversations.error} compact />
          ) : (
            groups.map((g) => (
              <div key={g.label} className="mb-3">
                <p className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {g.label}
                </p>
                {g.items.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => void openConversation(c.id)}
                    className={cn(
                      "block w-full truncate rounded-md px-2 py-1.5 text-left text-sm text-foreground/80 hover:bg-accent hover:text-foreground",
                      c.id === conversationId && "bg-accent font-medium text-foreground",
                    )}
                  >
                    {c.title}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
        {credits.data && (
          <p className="border-t border-border pt-2 text-xs text-muted-foreground">
            {t("assistant.credits", "{{n}} AI credits left", { n: credits.data.remaining })}
          </p>
        )}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        <header className="flex items-center gap-3 border-b border-border px-4 py-3">
          <AssistantMark />
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-base font-semibold leading-tight">
              {t("assistant.heading", "InvAI Assistant")}
            </h1>
            <p className="truncate text-xs text-muted-foreground">
              {t("assistant.headingSub", "Answers from your shop's own data · read-only")}
            </p>
          </div>
          <Badge variant="outline" className="gap-1.5">
            <span className="size-1.5 rounded-full bg-success" />
            {t("assistant.poweredBy", "Claude")}
          </Badge>
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            onClick={newChat}
            aria-label={t("assistant.new", "New chat")}
          >
            <MessageSquarePlus />
          </Button>
        </header>

        <div ref={scrollRef} className="flex-1 overflow-y-auto">
          {messages.length === 0 ? (
            <div className="mx-auto flex max-w-2xl flex-col items-center gap-6 px-4 py-12 text-center">
              <AssistantMark size="lg" />
              <div className="space-y-2">
                <h2 className="text-2xl font-semibold tracking-tight">
                  {t("assistant.title", "Ask about your shop")}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {t(
                    "assistant.subtitle",
                    "Answers come from your own orders, costs and stock. Read-only; buyer details never leave InvAI.",
                  )}
                </p>
              </div>
              <div className="grid w-full gap-2 sm:grid-cols-2">
                {starters.map(({ text: s, icon: Icon }) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => void ask(s)}
                    className="group flex items-center gap-3 rounded-xl border border-border bg-background p-3 text-left text-sm transition hover:border-primary/40 hover:bg-primary/5 hover:shadow-sm"
                  >
                    <span
                      aria-hidden
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary group-hover:bg-primary group-hover:text-primary-foreground"
                    >
                      <Icon className="size-4" />
                    </span>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <ol className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-6" aria-live="polite">
              {messages.map((m) =>
                m.role === "user" ? (
                  <li key={m.id} className="flex justify-end">
                    <p className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-primary px-4 py-2.5 text-sm text-primary-foreground shadow-sm">
                      {m.text}
                    </p>
                  </li>
                ) : (
                  <li key={m.id} className="flex gap-3">
                    <AssistantMark size="sm" />
                    <div className="min-w-0 flex-1 space-y-2 pt-0.5">
                      {(m.tools.length > 0 || m.mock) && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {m.tools.map((s, i) => (
                            <span
                              // biome-ignore lint/suspicious/noArrayIndexKey: steps only append
                              key={i}
                              className={cn(
                                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs",
                                s.done
                                  ? "border-border bg-muted/50 text-muted-foreground"
                                  : "border-primary/30 bg-primary/5 text-primary",
                              )}
                            >
                              {s.done ? (
                                <Check className="size-3" />
                              ) : (
                                <Loader2 className="size-3 animate-spin" />
                              )}
                              {s.label}
                            </span>
                          ))}
                          {m.mock && <SampleDataBadge />}
                        </div>
                      )}
                      <div className="text-sm leading-relaxed">
                        <AssistantAnswer text={m.text} />
                      </div>
                      {m.streaming && !m.text && (
                        <ThinkingDots label={t("assistant.thinking", "Thinking…")} />
                      )}
                      {m.error && (
                        <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
                          {m.error}
                        </p>
                      )}
                      {m.recommendationIds && m.recommendationIds.length > 0 && (
                        <div className="flex flex-col gap-2">
                          {m.recommendationIds.map((id) => {
                            const rec = recommendationsById[id];
                            return rec ? (
                              <RecommendationCard
                                key={id}
                                rec={rec}
                                onVoted={(updated) =>
                                  setRecommendationsById((prev) => ({ ...prev, [id]: updated }))
                                }
                              />
                            ) : null;
                          })}
                        </div>
                      )}
                      {!m.streaming && m.text && <CopyButton text={m.text} />}
                    </div>
                  </li>
                ),
              )}
            </ol>
          )}
        </div>

        <form
          className="border-t border-border bg-background/60 px-4 pb-3 pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            void ask(input);
          }}
        >
          <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-border bg-background p-2 shadow-sm focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/15">
            <Textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void ask(input);
                }
              }}
              rows={1}
              maxLength={4000}
              placeholder={t("assistant.placeholder", "Ask about profit, orders, stock…")}
              className="max-h-40 min-h-10 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
              aria-label={t("assistant.placeholder", "Ask about profit, orders, stock…")}
            />
            {streaming ? (
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="rounded-full"
                onClick={() => abortRef.current?.abort()}
                aria-label={t("assistant.stop", "Stop")}
              >
                <Square />
              </Button>
            ) : (
              // Not disabled by an empty textarea: `ask()` already no-ops on a blank message, and
              // QA's e2e (`e2e/market.spec.ts`, `askStarter`) polls this exact button for "streaming
              // finished" after a starter click, which never fills the textarea.
              <Button
                type="submit"
                size="icon"
                className="rounded-full"
                aria-label={t("assistant.send", "Send")}
              >
                <ArrowUp />
              </Button>
            )}
          </div>
          <p className="mx-auto mt-1.5 max-w-3xl text-center text-[11px] text-muted-foreground">
            {t(
              "assistant.hint",
              "Enter to send · Shift+Enter for a new line · Check important numbers",
            )}
          </p>
        </form>
      </div>
    </div>
  );
}
