import { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";

// Centralized frontend configuration for the HTTP API and Socket.IO server.
const API_BASE = import.meta.env.VITE_API_BASE || "http://localhost:4000/api";
const SOCKET_BASE = import.meta.env.VITE_SOCKET_BASE || "http://localhost:4000";
const TOKEN_KEY = "coolchat-token";

// Small fetch helper so every request uses the same base URL and error handling.
async function api(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      "Content-Type": "application/json",
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {})
    },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "Request failed.");
  }

  return payload;
}

// Show human-friendly message times in the chat UI.
function formatTime(value) {
  return new Intl.DateTimeFormat([], {
    hour: "numeric",
    minute: "2-digit"
  }).format(new Date(value));
}

// Some server responses may omit messages, so normalize the shape for the UI.
function normalizeChat(chat) {
  return {
    ...chat,
    messages: chat.messages || []
  };
}

export default function App() {
  // Persist the session token so a page refresh keeps the user signed in.
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) || "");
  // Authenticated user profile returned by the backend.
  const [user, setUser] = useState(null);
  // All other users that can be contacted or added to groups.
  const [contacts, setContacts] = useState([]);
  // Conversation list shown in the sidebar.
  const [chats, setChats] = useState([]);
  // Tracks which conversation is open on the right side of the screen.
  const [selectedChatId, setSelectedChatId] = useState("");
  // Current text inside the message composer.
  const [messageDraft, setMessageDraft] = useState("");
  // Fields for the phone-based sign-in form.
  const [signinForm, setSigninForm] = useState({ name: "", phoneNumber: "" });
  // Fields used when creating a new group chat.
  const [groupForm, setGroupForm] = useState({ name: "", memberIds: [] });
  // Invite preview data shown on the sign-in screen.
  const [inviteInfo, setInviteInfo] = useState(null);
  // Last invite URL created by the current user.
  const [inviteUrl, setInviteUrl] = useState("");
  // Keeps per-chat typing state for "X is typing..." feedback.
  const [typingByChat, setTypingByChat] = useState({});
  // Shared error message surface for API failures.
  const [error, setError] = useState("");
  // Used while restoring a previous session on page load.
  const [loading, setLoading] = useState(Boolean(token));
  // Hold the live socket connection without causing re-renders.
  const socketRef = useRef(null);
  // Used to stop typing indicators shortly after the user pauses.
  const typingTimeoutRef = useRef(null);

  // Invite links use a query string such as ?invite=abcd1234.
  const inviteCode = new URLSearchParams(window.location.search).get("invite");
  // Prefer the currently selected chat; otherwise fall back to the first one.
  const selectedChat = chats.find((chat) => chat.id === selectedChatId) || chats[0] || null;

  // If the app was opened from an invite link, fetch invite details for the welcome screen.
  useEffect(() => {
    if (!inviteCode) {
      return;
    }

    api(`/invites/${inviteCode}`)
      .then(setInviteInfo)
      .catch(() => setInviteInfo(null));
  }, [inviteCode]);

  // Restore the authenticated experience whenever a token exists.
  useEffect(() => {
    if (!token) {
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);

    // Bootstrap returns profile, contact list, and chat list in one request.
    api("/bootstrap", { token })
      .then((payload) => {
        // Ignore the result if the component has already moved on.
        if (!active) {
          return;
        }

        setUser(payload.user);
        setContacts(payload.contacts);
        setChats(payload.chats.map(normalizeChat));
        setSelectedChatId((current) => current || payload.chats[0]?.id || "");
        setLoading(false);
      })
      .catch(() => {
        // If the token is invalid, clear local state and send the user back to sign-in.
        localStorage.removeItem(TOKEN_KEY);
        setToken("");
        setUser(null);
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token]);

  // Create the Socket.IO connection after the user is authenticated.
  useEffect(() => {
    if (!token || !user) {
      socketRef.current?.disconnect();
      socketRef.current = null;
      return;
    }

    const socket = io(SOCKET_BASE, {
      auth: { token }
    });

    // Join every known chat room after the socket connects.
    socket.on("connect", () => {
      chats.forEach((chat) => socket.emit("chat:join", chat.id));
    });

    // Upsert means "insert or update".
    // This keeps the sidebar in sync when a chat is created or modified elsewhere.
    socket.on("chat:upsert", (chat) => {
      setChats((current) => {
        const next = current.filter((item) => item.id !== chat.id);
        return [normalizeChat(chat), ...next];
      });
      socket.emit("chat:join", chat.id);
      setSelectedChatId((current) => current || chat.id);
    });

    // Append new incoming messages and re-sort chats by latest activity.
    socket.on("message:new", ({ chatId, message }) => {
      setChats((current) =>
        current
          .map((chat) =>
            chat.id === chatId
              ? { ...chat, messages: [...chat.messages, message] }
              : chat
          )
          .sort((a, b) => {
            const aDate = a.messages.at(-1)?.createdAt || a.createdAt;
            const bDate = b.messages.at(-1)?.createdAt || b.createdAt;
            return new Date(bDate) - new Date(aDate);
          })
      );
    });

    // Track who is currently typing in each chat room.
    socket.on("typing:update", ({ chatId, userId, name, active }) => {
      setTypingByChat((current) => {
        const existing = current[chatId] || [];
        const next = active
          ? [...existing.filter((item) => item.userId !== userId), { userId, name }]
          : existing.filter((item) => item.userId !== userId);

        return { ...current, [chatId]: next };
      });
    });

    socketRef.current = socket;
    return () => socket.disconnect();
  }, [token, user]);

  // When the chat list changes, make sure the socket joins any newly created chat rooms.
  useEffect(() => {
    if (!socketRef.current) {
      return;
    }

    chats.forEach((chat) => socketRef.current.emit("chat:join", chat.id));
  }, [chats]);

  // Sign in the user and store the returned session token locally.
  async function handleSignIn(event) {
    event.preventDefault();
    setError("");

    try {
      const payload = await api("/auth/signin", {
        method: "POST",
        body: {
          ...signinForm,
          inviteCode
        }
      });

      localStorage.setItem(TOKEN_KEY, payload.token);
      setToken(payload.token);
      // Remove the invite query from the URL after it has been consumed.
      window.history.replaceState({}, "", window.location.pathname);
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  // Ask the backend for a shareable invite link, then copy it to the clipboard.
  async function handleCreateInvite() {
    if (!token) {
      return;
    }

    try {
      setError("");
      const payload = await api("/invites", {
        method: "POST",
        token,
        body: {
          origin: window.location.origin
        }
      });

      setInviteUrl(payload.url);
      await navigator.clipboard.writeText(payload.url);
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  // Start or reopen a private conversation with another user.
  async function handleStartDirectChat(contactId) {
    try {
      setError("");
      const chat = await api("/chats/direct", {
        method: "POST",
        token,
        body: {
          otherUserId: contactId
        }
      });

      setChats((current) => [normalizeChat(chat), ...current.filter((item) => item.id !== chat.id)]);
      setSelectedChatId(chat.id);
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  // Create a new group chat from the selected members.
  async function handleCreateGroup(event) {
    event.preventDefault();

    try {
      setError("");
      const chat = await api("/chats/group", {
        method: "POST",
        token,
        body: groupForm
      });

      setChats((current) => [normalizeChat(chat), ...current.filter((item) => item.id !== chat.id)]);
      setSelectedChatId(chat.id);
      setGroupForm({ name: "", memberIds: [] });
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  // Add new people to the currently open group chat.
  async function handleAddMembers(memberIds) {
    if (!selectedChat) {
      return;
    }

    try {
      setError("");
      const chat = await api(`/groups/${selectedChat.id}/members`, {
        method: "POST",
        token,
        body: { memberIds }
      });

      setChats((current) => current.map((item) => (item.id === chat.id ? normalizeChat(chat) : item)));
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  // Send the composed message to the backend.
  async function handleSendMessage(event) {
    event.preventDefault();
    if (!selectedChat || !messageDraft.trim()) {
      return;
    }

    const nextMessage = messageDraft;
    // Optimistically clear the composer so sending feels responsive.
    setMessageDraft("");
    stopTyping();

    try {
      setError("");
      await api(`/chats/${selectedChat.id}/messages`, {
        method: "POST",
        token,
        body: {
          content: nextMessage
        }
      });
    } catch (requestError) {
      setError(requestError.message);
      setMessageDraft(nextMessage);
    }
  }

  // Update the draft and emit a typing signal while the user is entering text.
  function handleDraftChange(value) {
    setMessageDraft(value);
    if (!selectedChat || !socketRef.current) {
      return;
    }

    socketRef.current.emit("typing:start", { chatId: selectedChat.id });
    window.clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = window.setTimeout(() => {
      stopTyping();
    }, 1200);
  }

  // Stop broadcasting typing after a pause, blur, or successful send.
  function stopTyping() {
    if (!selectedChat || !socketRef.current) {
      return;
    }

    socketRef.current.emit("typing:stop", { chatId: selectedChat.id });
    window.clearTimeout(typingTimeoutRef.current);
  }

  // Toggle contacts in and out of the "new group" checklist.
  function toggleGroupMember(memberId) {
    setGroupForm((current) => ({
      ...current,
      memberIds: current.memberIds.includes(memberId)
        ? current.memberIds.filter((id) => id !== memberId)
        : [...current.memberIds, memberId]
    }));
  }

  // Clear all local session state and return to the sign-in screen.
  function signOut() {
    localStorage.removeItem(TOKEN_KEY);
    setToken("");
    setUser(null);
    setChats([]);
    setContacts([]);
    setInviteUrl("");
  }

  // Loading state shown while we try to restore a previous session.
  if (loading) {
    return <div className="center-panel">Loading your chats...</div>;
  }

  // Unauthenticated experience: landing page + sign-in form.
  if (!token || !user) {
    return (
      <div className="auth-shell">
        <section className="hero-panel">
          <p className="eyebrow">React + Node Chat Starter</p>
          <h1>Phone-first chat with invite links and group conversations.</h1>
          <p className="hero-copy">
            This starter uses a simple phone number sign-in flow today, with room to add SMS OTP
            verification later.
          </p>
          {inviteInfo ? (
            <div className="invite-banner">
              <strong>{inviteInfo.inviter?.name}</strong> invited you to join CoolChat.
            </div>
          ) : null}
        </section>

        <form className="card auth-card" onSubmit={handleSignIn}>
          <h2>Sign in</h2>
          <label>
            Full name
            <input
              value={signinForm.name}
              onChange={(event) => setSigninForm((current) => ({ ...current, name: event.target.value }))}
              placeholder="Ada Lovelace"
              required
            />
          </label>
          <label>
            Phone number
            <input
              value={signinForm.phoneNumber}
              onChange={(event) =>
                setSigninForm((current) => ({ ...current, phoneNumber: event.target.value }))
              }
              placeholder="+2348012345678"
              required
            />
          </label>
          {error ? <p className="error-text">{error}</p> : null}
          <button type="submit">Enter chat</button>
        </form>
      </div>
    );
  }

  const typingUsers = (typingByChat[selectedChat?.id] || []).filter((item) => item.userId !== user.id);
  // For the add-members menu, only show contacts who are not already in the group.
  const availableGroupMembers = contacts.filter(
    (contact) => !selectedChat?.members?.some((member) => member.id === contact.id)
  );

  return (
    <div className="app-shell">
      {/* Left sidebar: profile, invite action, chat list, contacts, and group creator. */}
      <aside className="sidebar">
        <div className="brand-card">
          <p className="eyebrow">CoolChat</p>
          <h2>{user.name}</h2>
          <p>{user.phoneNumber}</p>
          <div className="sidebar-actions">
            <button type="button" onClick={handleCreateInvite}>
              Copy invite link
            </button>
            <button type="button" className="ghost-button" onClick={signOut}>
              Sign out
            </button>
          </div>
          {inviteUrl ? <p className="success-text">Invite copied: {inviteUrl}</p> : null}
        </div>

        <section className="card section-card">
          <div className="section-heading">
            <h3>Chats</h3>
          </div>
          <div className="chat-list">
            {chats.map((chat) => (
              <button
                key={chat.id}
                type="button"
                className={`chat-list-item ${chat.id === selectedChat?.id ? "active" : ""}`}
                onClick={() => setSelectedChatId(chat.id)}
              >
                <strong>{chat.name}</strong>
                <span>{chat.messages.at(-1)?.content || "No messages yet"}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="card section-card">
          <div className="section-heading">
            <h3>Start a direct chat</h3>
          </div>
          <div className="contact-list">
            {contacts.map((contact) => (
              <button key={contact.id} type="button" onClick={() => handleStartDirectChat(contact.id)}>
                <strong>{contact.name}</strong>
                <span>{contact.phoneNumber}</span>
              </button>
            ))}
            {!contacts.length ? <p className="muted-text">Invite someone to begin building your network.</p> : null}
          </div>
        </section>

        <section className="card section-card">
          <div className="section-heading">
            <h3>Create a group</h3>
          </div>
          <form className="group-form" onSubmit={handleCreateGroup}>
            <input
              placeholder="Product team"
              value={groupForm.name}
              onChange={(event) => setGroupForm((current) => ({ ...current, name: event.target.value }))}
              required
            />
            <div className="checkbox-grid">
              {contacts.map((contact) => (
                <label key={contact.id} className="checkbox-card">
                  <input
                    type="checkbox"
                    checked={groupForm.memberIds.includes(contact.id)}
                    onChange={() => toggleGroupMember(contact.id)}
                  />
                  <span>{contact.name}</span>
                </label>
              ))}
            </div>
            <button type="submit">Create group</button>
          </form>
        </section>
      </aside>

      {/* Main conversation area for the currently selected chat. */}
      <main className="chat-panel">
        {selectedChat ? (
          <>
            <header className="chat-header">
              <div>
                <p className="eyebrow">{selectedChat.type === "group" ? "Group chat" : "Direct chat"}</p>
                <h1>{selectedChat.name}</h1>
                <p className="muted-text">{selectedChat.members.map((member) => member.name).join(", ")}</p>
              </div>
              {selectedChat.type === "group" && availableGroupMembers.length ? (
                <details className="member-picker">
                  <summary>Add members</summary>
                  <div className="member-picker-body">
                    {availableGroupMembers.map((contact) => (
                      <button key={contact.id} type="button" onClick={() => handleAddMembers([contact.id])}>
                        {contact.name}
                      </button>
                    ))}
                  </div>
                </details>
              ) : null}
            </header>

            {error ? <div className="inline-banner error-text">{error}</div> : null}

            {/* Message history for the active conversation. */}
            <section className="messages-panel">
              {selectedChat.messages.map((message) => (
                <article
                  key={message.id}
                  className={`message-bubble ${message.senderId === user.id ? "outgoing" : "incoming"}`}
                >
                  <strong>{message.sender?.name || "Unknown user"}</strong>
                  <p>{message.content}</p>
                  <span>{formatTime(message.createdAt)}</span>
                </article>
              ))}
              {!selectedChat.messages.length ? (
                <div className="empty-state">Send the first message to get this conversation started.</div>
              ) : null}
            </section>

            {/* Composer used to send new messages and show typing feedback. */}
            <footer className="composer-shell">
              <div className="typing-line">
                {typingUsers.length ? `${typingUsers.map((item) => item.name).join(", ")} typing...` : ""}
              </div>
              <form className="composer" onSubmit={handleSendMessage}>
                <input
                  value={messageDraft}
                  onChange={(event) => handleDraftChange(event.target.value)}
                  onBlur={stopTyping}
                  placeholder={`Message ${selectedChat.name}`}
                />
                <button type="submit">Send</button>
              </form>
            </footer>
          </>
        ) : (
          <div className="center-panel">Start a direct chat or create a group to begin messaging.</div>
        )}
      </main>
    </div>
  );
}
