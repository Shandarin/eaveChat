import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ActionBarPrimitive, AssistantRuntimeProvider, ComposerPrimitive,
  MessagePartPrimitive, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { replyProblems, visibleReplyError } from "../chat/errors.mjs";
import { pageSize } from "../chat/history.mjs";
import { healthLabel, usageLines } from "../chat/usage-lines.mjs";
import "./style.css";
function Brand() {
  return (
    <b className="brand">
      <img className="brand-icon" src="/icon.png" alt="" width="32" height="32" />
      EaveChat
    </b>
  );
}

function textContent(parts) {
  return parts.filter(part => part.type === "text").map(part => part.text).join("");
}

function convertMessage({ id, role, parts }) {
  return { id, role, content: textContent(parts) };
}

function Markdown() {
  return <MarkdownTextPrimitive smooth={false} skipHtml disallowedElements={["img"]} />;
}

function ChatMessage({ message }) {
  const user = message.role === "user";
  if (!message.content.length) return null;
  return (
    <MessagePrimitive.Root render={<article />} className={message.role}>
      <span className="visually-hidden">{user ? "你的消息" : "EaveChat 回复"}</span>
      <MessagePrimitive.Parts components={{ Text: user ? MessagePartPrimitive.Text : Markdown }} />
      {!user && (
        <ActionBarPrimitive.Copy className="link copy-reply">
          {message.isCopied ? "已复制" : "复制回复"}
        </ActionBarPrimitive.Copy>
      )}
    </MessagePrimitive.Root>
  );
}

function Usage({ busy }) {
  const [health, setHealth] = useState(null);
  async function check() {
    setHealth({status:"checking"});
    try {
      const response = await fetch("/model-health", {cache:"no-store", signal:AbortSignal.timeout(27000)});
      if (!response.ok) throw Error();
      setHealth(await response.json());
    } catch {
      setHealth({status:"unknown"});
    }
  }
  const [info, setInfo] = useState(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    setInfo(null);
    fetch("/usage", { cache:"no-store", signal:controller.signal })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(data => { if (!controller.signal.aborted) setInfo(data); })
      .catch(() => { if (!controller.signal.aborted) setInfo(false); });
    return () => controller.abort();
  }, [busy, refresh]);
  if (!info) return <p className="chat-settings" role="status">{info === false ? "暂时无法读取用量，请重新打开。" : "正在读取用量…"}</p>;
  return <section className="chat-settings usage">
    <b>{{ "workers-ai": "Cloudflare Workers AI", runpod: "Runpod", modal: "Modal" }[info.provider] ?? info.provider} · {info.model}</b>
    <button className="link" disabled={busy} onClick={() => setRefresh(refresh + 1)}>刷新</button>
    {info.canCheckModel && <button className="link" disabled={busy || health?.status === "checking"} onClick={check}>检查模型来源</button>}
    {health && <div role="status">{health.status === "checking" ? "正在检查 Hugging Face…" : healthLabel(health.status)}
      {health.checked && " · " + new Date(health.checked).toLocaleTimeString()}</div>}
    {info.provider === "runpod" && !info.canCheckModel && <div>此实例未记录模型版本，无法核对下载路径。</div>}
    {info.endpoint === "unhealthy" && <div role="alert">Runpod Worker 异常，请检查模型下载和启动配置。</div>}
    {info.provider === "runpod" && (info.status === "payment" || Number.isFinite(info.balance) && info.balance <= 0) &&
      <div role="alert">请核对 Runpod 余额和付款状态。 <a href="https://console.runpod.io/" target="_blank" rel="noreferrer">打开 Runpod 控制台</a></div>}
    <dl>{usageLines(info).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    <small>— 表示未返回数据或无读取权限。估算仅含有数据的请求，不含闲置、冷启动或免费额度调整。账单可能延迟。</small>
  </section>;
}

function Room({ dark, toggleTheme, canThink }) {
  const agent = useAgent({ agent: "chat-agent", name: "personal" });
  const pending = useRef("");
  const { messages, setMessages, sendMessage, status, error, stop } = useAgentChat({
    agent,
    onError: restoreDraft,
    headers: { "X-EaveChat-Page": "1" },
    syncMessagesToServer: false,
    // Never replay a stale tab's history after another device cleared it.
    prepareSendMessagesRequest: ({ messages }) => ({ body: { messages: messages.slice(-1) } }),
  });
  const [oldest, setOldest] = useState(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const firstId = messages[0]?.id;
  const [systemPrompt, setSystemPrompt] = useState(() => localStorage.getItem("systemPrompt") || "");
  const [showSettings, setShowSettings] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [privacyNotice, setPrivacyNotice] = useState("");
  const privacyChannel = useRef(null);
  useEffect(() => {
    const channel = new BroadcastChannel("eavechat-privacy");
    privacyChannel.current = channel;
    channel.onmessage = () => location.reload();
    return () => channel.close();
  }, []);
  const [thinking, setThinking] = useState(false);
  const busy = ["submitted", "streaming"].includes(status);
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage,
    isRunning: busy,
    isDisabled: clearing,
    onCancel: stop,
    async onNew({ content }) {
      const text = textContent(content).trim();
      if (busy || clearing || !text) return;
      pending.current = text;
      try {
        await sendMessage({ text, metadata: { systemPrompt, thinking: canThink && thinking } });
      } catch {
        restoreDraft();
      } finally {
        pending.current = "";
      }
    },
  });

  function restoreDraft() {
    const composer = runtime.thread.composer;
    if (pending.current && !composer.getState().text) composer.setText(pending.current);
  }

  async function readHistory(before) {
    setLoadingHistory(true);
    setHistoryError("");
    try {
      const query = before ? "?" + new URLSearchParams({ page: "1", before }) : "";
      const response = await fetch("/agents/chat-agent/personal/get-messages" + query, { cache: "no-store" });
      if (!response.ok) throw Error();
      const items = await response.json();
      if (!Array.isArray(items)) throw Error();
      if (!before) return exportChat(items);
      if (items.length < pageSize) setOldest(items[0]?.id ?? before);
      setMessages(current => current[0]?.id === before ? [...items, ...current] : current);
    } catch {
      setHistoryError("无法读取聊天记录，请重试。");
    } finally {
      setLoadingHistory(false);
    }
  }

  async function clearData(local) {
    if (!confirm(local
      ? "清除本浏览器中此实例的系统提示词、草稿和主题，并退出登录？服务器聊天记录将保留。请先保存访问密钥。"
      : "清空此实例的全部聊天记录和本地用量统计？无法在聊天页恢复。已导出的文件和供应商账单不会被删除。")) return;
    setClearing(true);
    setPrivacyNotice("");
    try {
      const response = await fetch(local ? "/logout" : "/agents/chat-agent/personal/history",
        { method: local ? "POST" : "DELETE" });
      if (response.status !== 204) throw Error();
      if (local) {
        localStorage.removeItem("systemPrompt");
        localStorage.removeItem("eavechat-theme");
        privacyChannel.current.postMessage("logout");
        location.reload();
        return;
      }
      setMessages([]);
      setOldest(null);
      setHistoryError("");
      setPrivacyNotice("已清空全部聊天记录");
    } catch {
      setPrivacyNotice(local ? "未能完成本机清除，请重试。" : "无法确认记录已清空，请刷新核对。");
    } finally {
      setClearing(false);
    }
  }

  function exportChat(items) {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(items, null, 2)], {
        type: "application/json",
      }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "eavechat-history.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root render={<main />} className="chat">
        <header>
          <Brand />
          <nav aria-label="聊天操作">
            <button
              type="button"
              className="link theme-toggle"
              aria-label={dark ? "切换到日间模式" : "切换到夜间模式"}
              onClick={toggleTheme}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {!dark ? (
                  <>
                    <circle cx="12" cy="12" r="4" />
                    <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M19 5l-1.4 1.4M6.4 17.6 5 19" />
                  </>
                ) : (
                  <path d="M20.4 15.2A8.6 8.6 0 0 1 8.8 3.6 8.6 8.6 0 1 0 20.4 15.2Z" />
                )}
              </svg>
            </button>
            <a className="link" href="https://eavechat-page.pages.dev/#management" target="_blank" rel="noreferrer">部署管理</a>
            <a className="link" href="https://eavechat-page.pages.dev/cost.html" target="_blank" rel="noreferrer">费用估算</a>
            <button className="link" aria-expanded={showUsage} onClick={() => { setShowSettings(false); setShowUsage(!showUsage); }}>用量与账单</button>
            <button className="link" aria-expanded={showSettings} onClick={() => { setShowUsage(false); setShowSettings(!showSettings); }}>聊天设置</button>
            <button className="link" disabled={loadingHistory || clearing} onClick={() => readHistory()}>
              导出对话
            </button>
            <button
              className="link"
              onClick={async () => {
                await fetch("/logout", { method: "POST" });
                location.reload();
              }}
            >
              退出
            </button>
          </nav>
        </header>
        {showUsage && <Usage busy={busy} />}
        {showSettings && (
          <section className="chat-settings" aria-label="聊天设置">
            <label>
              系统提示词
              <textarea
                maxLength={4096}
                value={systemPrompt}
                onChange={event => {
                  setSystemPrompt(event.target.value);
                  localStorage.setItem("systemPrompt", event.target.value);
                }}
                placeholder="留空使用默认提示词"
              />
            </label>
            <div className="privacy-actions">
              <button className="link" disabled={busy || clearing || loadingHistory} onClick={() => clearData(false)}>清空全部聊天记录</button>
              <button className="link" disabled={busy || clearing || loadingHistory} onClick={() => clearData(true)}>清除本机数据</button>
              <span role="status">{privacyNotice}</span>
            </div>
          </section>
        )}
        <ThreadPrimitive.Viewport className="thread" aria-label="聊天记录" role="region">
          <div className="messages" role="log" aria-label="消息">
            {messages.length >= pageSize && firstId !== oldest && (
              <button className="link" disabled={loadingHistory || busy || clearing} onClick={() => readHistory(firstId)}>
                加载更早的消息
              </button>
            )}
            {historyError && <p role="alert">{historyError}</p>}
            <ThreadPrimitive.Messages>
              {({ message }) => <ChatMessage message={message} />}
            </ThreadPrimitive.Messages>
            {(error || agent.connectionError) && (
              <p role="alert">{agent.connectionError ? replyProblems.connection : visibleReplyError(error)}
                {!agent.connectionError && !showUsage &&
                  <button type="button" className="link" onClick={() => { setShowSettings(false); setShowUsage(true); }}>查看实例状态</button>}
              </p>
            )}
            <div role="status">
              {busy && (
                <div className="reply-spinner">
                  <span className="visually-hidden">正在生成回复</span>
                </div>
              )}
            </div>
          </div>
        </ThreadPrimitive.Viewport>
        <ComposerPrimitive.Root className={canThink ? "composer with-thinking" : "composer"}>
          <ComposerPrimitive.Input
            aria-label="消息"
            placeholder="输入消息…"
            maxLength={4096}
            maxRows={3}
            addAttachmentOnPaste={false}
            unstable_insertNewlineOnTouchEnter
          />
          {canThink && (
            <label className="thinking-option">
              <input type="checkbox" checked={thinking} onChange={(e) => setThinking(e.target.checked)} />
              思考模式
            </label>
          )}
          {busy ? (
            <ComposerPrimitive.Cancel className="composer-action" aria-label="停止等待">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </ComposerPrimitive.Cancel>
          ) : (
            <ComposerPrimitive.Send className="composer-action" aria-label="发送消息">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5m-6 6 6-6 6 6" />
              </svg>
            </ComposerPrimitive.Send>
          )}
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
function App() {
  const [dark, setDark] = useState(() => {
    try {
      return localStorage.getItem("eavechat-theme") === "dark";
    } catch {
      return false;
    }
  });
  const [state, set] = useState("loading"),
    [pass, key] = useState(""),
    [err, msg] = useState("");
  const [canThink, setCanThink] = useState(false);
  function enter(response) {
    setCanThink(response.headers.get("X-EaveChat-Thinking") === "1");
    set("in");
  }
  async function login(value) {
    try {
      const r = await fetch("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pass: value }),
      });
      if (r.ok) {
        key("");
        enter(r);
        return;
      }
    } catch {}
    set("out");
    msg("无法登录，请检查访问密钥。");
  }
  useEffect(() => {
    const p = new URLSearchParams(location.hash.slice(1)).get("key");
    history.replaceState(null, "", location.pathname);
    if (p) login(p);
    else
      fetch("/session")
        .then((r) => {
          if (r.ok) enter(r);
          else set("out");
        })
        .catch(() => set("out"));
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      if (dark) localStorage.setItem("eavechat-theme", "dark");
      else localStorage.removeItem("eavechat-theme");
    } catch {
      // The current tab can still change theme when browser storage is disabled.
    }
  }, [dark]);
  if (state === "in") return <Room dark={dark} canThink={canThink} toggleTheme={() => setDark((value) => !value)} />;
  return (
    <main className="login">
      <header>
        <Brand />
      </header>
      <section>
        <h1>打开私人对话</h1>
        {state === "loading" ? (
          <p>正在连接…</p>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              login(pass);
            }}
          >
            <label>
              访问密钥
              <input
                required
                type="password"
                value={pass}
                onChange={(e) => key(e.target.value)}
              />
            </label>
            <button>进入聊天</button>
            <p role="alert">{err}</p>
          </form>
        )}
      </section>
    </main>
  );
}
createRoot(document.getElementById("root")).render(<App />);
