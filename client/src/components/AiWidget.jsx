import { useEffect, useRef, useState } from 'react';
import { Bot, Send, X } from 'lucide-react';
import { apiPost } from '../api';
import { useApp } from '../context/AppContext';

export function AiChatPanel({ endpoint, greeting, placeholder, onActionDone, quickPrompts = [] }) {
  const { t, addToast } = useApp();
  const [messages, setMessages] = useState([
    { role: 'bot', text: greeting, engine: '' },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState(null);
  const logRef = useRef(null);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [messages, busy]);

  const sendMessage = async (textToSend, confirmed = false) => {
    const clean = String(textToSend || '').trim();
    if (!clean || busy) return;
    setBusy(true);
    setPendingConfirm(null);

    if (!confirmed) {
      setMessages((prev) => [...prev, { role: 'user', text: clean }]);
      setInput('');
    }

    const history = messages.slice(-6).map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text }));
    try {
      const resp = await apiPost(endpoint, { message: clean, history, confirmed });
      const replyText = resp.reply || resp.message || 'Done.';
      setMessages((prev) => [...prev, { role: 'bot', text: replyText, engine: resp.engine || '' }]);

      if (resp.needs_confirmation) {
        setPendingConfirm(clean);
      }
      if (resp.order_created || resp.meal_logged) {
        if (resp.order_created) addToast('Order placed via AI Assistant!', 'success');
        if (resp.meal_logged) addToast('Meal entry logged via Copilot!', 'success');
        if (typeof onActionDone === 'function') onActionDone(resp);
      }
    } catch (err) {
      setMessages((prev) => [...prev, { role: 'bot', text: `Error: ${err.message}`, isError: true }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sr-stack">
      <div className="sr-chat-log" ref={logRef}>
        {messages.map((m, idx) => (
          <div key={idx} className={`sr-chat-msg ${m.role === 'user' ? 'sr-chat-user' : 'sr-chat-bot'}`}>
            <div>{m.text}</div>
            {m.engine && <div className="sr-small sr-muted" style={{ marginTop: 4 }}>via {m.engine}</div>}
          </div>
        ))}
        {busy && (
          <div className="sr-chat-msg sr-chat-bot" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="sr-spinner" />
            <span>{t('thinking')}</span>
          </div>
        )}
      </div>

      {pendingConfirm && !busy && (
        <div className="sr-alert sr-alert-info" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <span>Confirm logging this meal entry?</span>
          <div className="sr-actions-row">
            <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => sendMessage(pendingConfirm, true)}>
              Confirm & Log Meal
            </button>
            <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => setPendingConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {quickPrompts.length > 0 && (
        <div className="sr-actions-row">
          {quickPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="sr-btn sr-btn-outline sr-btn-sm"
              disabled={busy}
              onClick={() => sendMessage(prompt)}
            >
              {prompt}
            </button>
          ))}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          sendMessage(input);
        }}
        style={{ display: 'flex', gap: 8 }}
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={placeholder}
          disabled={busy}
          aria-label={placeholder}
        />
        <button type="submit" className="sr-btn sr-btn-accent" disabled={busy || !input.trim()} style={{ flexShrink: 0 }}>
          {busy ? <span className="sr-spinner" /> : <Send size={15} />}
          <span>{t('ask_ai')}</span>
        </button>
      </form>
    </div>
  );
}

export function FloatingAiAssistant({ endpoint, title, greeting, placeholder, onActionDone, observeSelector, quickPrompts = [] }) {
  const [open, setOpen] = useState(false);
  const [hiddenByInline, setHiddenByInline] = useState(false);

  // Hide FAB when inline assistant section is visible so they never overlap (e.g. 1024x576)
  useEffect(() => {
    if (!observeSelector) return undefined;
    const target = document.querySelector(observeSelector);
    if (!target || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setHiddenByInline(visible);
        if (visible) setOpen(false);
      },
      { threshold: 0.2 }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [observeSelector]);

  return (
    <>
      {open && (
        <div className="sr-ai-drawer" role="dialog" aria-label={title}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 14px', background: '#012D1D', color: '#FDF9F2' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: '0.92rem' }}>
              <Bot size={18} />
              <span>{title}</span>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              style={{ background: 'transparent', border: 'none', color: '#FDF9F2', cursor: 'pointer', padding: 4 }}
              aria-label="Close assistant"
            >
              <X size={18} />
            </button>
          </div>
          <div style={{ padding: 12 }}>
            <AiChatPanel
              endpoint={endpoint}
              greeting={greeting}
              placeholder={placeholder}
              onActionDone={onActionDone}
              quickPrompts={quickPrompts}
            />
          </div>
        </div>
      )}

      <button
        type="button"
        id="floating-assistant"
        className={`sr-fab ${hiddenByInline && !open ? 'is-hidden' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={title}
      >
        <Bot size={17} />
        <span>{title}</span>
      </button>
    </>
  );
}
