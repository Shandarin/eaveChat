import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import "./style.css";
function Room() {
  const agent = useAgent({ agent: "chat-agent", name: "personal" });
  const { messages, sendMessage, status, error, stop } = useAgentChat({
    agent,
  });
  const [draft, setDraft] = useState("");
  const busy = ["submitted", "streaming"].includes(status);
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
    <main>
      <header>
        <b>EaveChat</b>
        <nav>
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
      <section className="room">
        <h1>我的对话</h1>
        {!messages.length && <p>发送第一条消息，开始和你的私人助手聊天。</p>}
        <div aria-live="polite">
          {messages.map((m) => (
            <article key={m.id} className={m.role}>
              <small>{m.role === "user" ? "你" : "EaveChat"}</small>
              <div>
                {m.parts
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("")}
              </div>
            </article>
          ))}
        </div>
        {error && (
          <p role="alert">本轮未完成。请检查实例状态，或稍后重新发送。</p>
        )}
        {busy && <p role="status">等待模型与本机检查完成…</p>}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!busy && draft.trim()) {
              const text = draft.trim();
              setDraft("");
              try {
                await sendMessage({ text });
              } catch {
                setDraft(text);
              }
            }
          }}
        >
          <label>
            消息
            <textarea
              required
              maxLength={4096}
              rows={3}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
          {busy ? (
            <button type="button" onClick={stop}>
              停止等待
            </button>
          ) : (
            <button disabled={!draft.trim()}>发送消息</button>
          )}
        </form>
      </section>
    </main>
  );
}
function App() {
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
  if (state === "in") return <Room />;
  return (
    <main>
      <header>
        <b>EaveChat</b>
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
