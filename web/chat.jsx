import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { replyProblems, visibleReplyError } from "../chat/errors.mjs";
import "./style.css";
function Brand() {
  return (
    <b className="brand">
      <span className="brand-icon"><img src="/icon.png" alt="" width="30" height="30" /></span>
      EaveChat
    </b>
  );
}

function Room({ dark, toggleTheme }) {
  const agent = useAgent({ agent: "chat-agent", name: "personal" });
  const { messages, sendMessage, status, error, stop } = useAgentChat({
    agent,
  });
  const [draft, setDraft] = useState("");
  const busy = ["submitted", "streaming"].includes(status);
  const thread = useRef(null);
  const followLatest = useRef(true);
  useLayoutEffect(() => {
    if (followLatest.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [messages, busy, error]);
  function exportChat() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(messages, null, 2)], {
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
    <main className="chat">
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
          <button className="link" onClick={exportChat}>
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
      <section
        className="thread"
        aria-label="聊天记录"
        ref={thread}
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          followLatest.current = scrollHeight - scrollTop - clientHeight < 64;
        }}
      >
        <div className="messages" role="log" aria-label="消息">
          {messages.map((m) => (
            <article key={m.id} className={m.role}>
              <span className="visually-hidden">{m.role === "user" ? "你的消息" : "EaveChat 回复"}</span>
              <div>
                {m.parts
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("")}
              </div>
            </article>
          ))}
          {(error || agent.connectionError) && (
            <p role="alert">{agent.connectionError ? replyProblems.connection : visibleReplyError(error)}</p>
          )}
          <div role="status">
            {busy && (
              <div className="reply-spinner">
                <span className="visually-hidden">正在生成回复</span>
              </div>
            )}
          </div>
        </div>
      </section>
      <form
        className="composer"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!busy && draft.trim()) {
            const text = draft.trim();
            followLatest.current = true;
            setDraft("");
            try {
              await sendMessage({ text });
            } catch {
              setDraft(text);
            }
          }
        }}
      >
        <label className="visually-hidden" htmlFor="chat-draft">消息</label>
        <div className="composer-field" data-draft={draft}>
          <textarea
            id="chat-draft"
            placeholder="输入消息…"
            required
            maxLength={4096}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </div>
        {busy ? (
          <button className="composer-action" type="button" aria-label="停止等待" onClick={stop}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
        ) : (
          <button className="composer-action" type="submit" aria-label="发送消息" disabled={!draft.trim()}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5m-6 6 6-6 6 6" />
            </svg>
          </button>
        )}
      </form>
    </main>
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
  async function login(value) {
    try {
      const r = await fetch("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pass: value }),
      });
      if (r.ok) {
        key("");
        set("in");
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
        .then((r) => set(r.ok ? "in" : "out"))
        .catch(() => set("out"));
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      localStorage.setItem("eavechat-theme", dark ? "dark" : "light");
    } catch {
      // The current tab can still change theme when browser storage is disabled.
    }
  }, [dark]);
  if (state === "in") return <Room dark={dark} toggleTheme={() => setDark((value) => !value)} />;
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
