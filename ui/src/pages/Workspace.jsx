import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { api } from '../api/client'
import { useConversationRead } from '../hooks/useConversationRead'
import { useWebSocket } from '../ws/useWebSocket'
import { useVoiceRecorder, voiceRecordingSupported, formatElapsed } from '../hooks/useVoiceRecorder'

function formatJid(jid) {
  if (jid.endsWith('@s.whatsapp.net')) return '+' + jid.replace('@s.whatsapp.net', '')
  if (jid.endsWith('@g.us')) return 'Group ' + jid.split('@')[0].slice(-6)
  if (jid.endsWith('@lid')) return 'Contact ' + jid.split('@')[0].slice(-6)
  return jid.split('@')[0]
}

function timeAgo(ts) {
  if (!ts) return ''
  const diff = Date.now() - new Date(ts).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h`
  const days = Math.floor(hrs / 24)
  if (days < 7) return `${days}d`
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

// Chats whose picture failed recently, so scrolling a row back into view or
// re-rendering the list does not ask again. Expires so a picture that was
// missing only because WhatsApp was reconnecting turns up later.
const PICTURE_RETRY_MS = 10 * 60 * 1000

// How often websocket events may refetch the chat list.
const CHANNEL_RELOAD_MS = 1000
const pictureMisses = new Map()

function hasPicture(jid) {
  if (!jid || !/@(s\.whatsapp\.net|lid|g\.us)$/.test(jid)) return false
  const missedAt = pictureMisses.get(jid)
  return !missedAt || Date.now() - missedAt > PICTURE_RETRY_MS
}

function Avatar({ name, jid, size = 'md' }) {
  const label = name || formatJid(jid)
  const initial = label.replace(/^\+/, '').charAt(0).toUpperCase()
  const colors = ['bg-emerald-700', 'bg-blue-700', 'bg-purple-700', 'bg-orange-700', 'bg-pink-700', 'bg-teal-700', 'bg-rose-700', 'bg-cyan-700']
  const idx = (jid || '').split('').reduce((a, c) => a + c.charCodeAt(0), 0) % colors.length
  const sizeClass = size === 'sm' ? 'w-8 h-8 text-xs' : 'w-10 h-10 text-sm'
  const isGroup = jid?.endsWith('@g.us')
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(() => !hasPicture(jid))

  useEffect(() => {
    setLoaded(false)
    setFailed(!hasPicture(jid))
  }, [jid])

  return (
    <div className={`${sizeClass} ${colors[idx]} relative overflow-hidden rounded-full flex items-center justify-center font-semibold text-white flex-shrink-0`}>
      {isGroup ? (
        <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20"><path d="M13 6a3 3 0 11-6 0 3 3 0 016 0zM18 8a2 2 0 11-4 0 2 2 0 014 0zM14 15a4 4 0 00-8 0v1h8v-1zM6 8a2 2 0 11-4 0 2 2 0 014 0zM16 18v-1a5.97 5.97 0 00-.75-2.906A3.005 3.005 0 0119 17v1h-3zM4.75 14.094A5.97 5.97 0 004 17v1H1v-1a3 3 0 013.75-2.906z" /></svg>
      ) : initial}
      {!failed && (
        // Lazy, so only rows on screen ask the server, which in turn is the
        // only thing that asks WhatsApp. The initials stay underneath until
        // the image has actually loaded.
        <img
          src={`/api/channels/${encodeURIComponent(jid)}/picture`}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setLoaded(true)}
          onError={() => {
            pictureMisses.set(jid, Date.now())
            setFailed(true)
          }}
          className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-150 ${loaded ? 'opacity-100' : 'opacity-0'}`}
        />
      )}
    </div>
  )
}

function ChannelRow({ channel, active, onClick, onDragStart }) {
  const name = channel.display_name || formatJid(channel.jid)
  const preview = channel.last_message?.body
  const mediaPreview = { image: 'Photo', video: 'Video', doc: 'Document', audio: 'Audio', sticker: 'Sticker' }
  const msgPreview = preview || (channel.last_message?.type ? mediaPreview[channel.last_message.type] || '' : '')

  return (
    <div
      draggable
      title={channel.unread_known === false ? 'Unread count has not been synced for this chat' : undefined}
      onDragStart={onDragStart}
      onClick={onClick}
      className={`flex items-center gap-3 px-3 py-2.5 cursor-pointer transition-all duration-150 border-l-2
        ${active
          ? 'bg-neutral-800/80 border-l-accent'
          : 'border-l-transparent hover:bg-neutral-800/40'
        }`}
    >
      <Avatar name={channel.display_name} jid={channel.jid} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13px] font-medium truncate text-neutral-200">{name}</span>
          <span className="text-[10px] text-neutral-500 flex-shrink-0">{timeAgo(channel.last_message?.timestamp)}</span>
        </div>
        <div className="flex items-center justify-between gap-2 mt-0.5">
          <p className="text-xs text-neutral-500 truncate">{msgPreview}</p>
          {channel.unread_count > 0 && (
            <span aria-label={`${channel.unread_count} unread messages`} className="bg-accent text-black text-[10px] font-bold min-w-[18px] h-[18px] rounded-full flex items-center justify-center flex-shrink-0">
              {channel.unread_count > 99 ? '99+' : channel.unread_count}
            </span>
          )}
          {!(channel.unread_count > 0) && (channel.marked_unread || channel.unread_lower_bound > 0) && (
            <span aria-label="Unread messages, count unavailable" title="Unread messages; exact count is not synced"
              className="bg-accent w-2 h-2 rounded-full flex-shrink-0" />
          )}
        </div>
      </div>
    </div>
  )
}

function MediaBlock({ msg, label }) {
  const [hasError, setHasError] = useState(false)
  const [reason, setReason] = useState(null)
  const [retryKey, setRetryKey] = useState(0)

  // The element's onError says nothing about why. Ask the endpoint directly so
  // the chip can name the cause instead of leaving it in the server log.
  const explainFailure = async () => {
    setHasError(true)
    try {
      const res = await fetch(src, { credentials: 'include' })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setReason(body?.error || `HTTP ${res.status}`)
      }
    } catch (_) {
      setReason('could not reach the server')
    }
  }
  // A voice note we just recorded plays from the browser's copy: while it is
  // sending there is nothing on the server to fetch yet.
  const src = msg.localUrl || `/api/channels/${encodeURIComponent(msg.jid)}/messages/${msg.id}/media`
  const srcWithRetry = retryKey > 0 && !msg.localUrl ? `${src}?t=${retryKey}` : src
  const size = msg.media_size > 0 ? `${(msg.media_size / 1024).toFixed(0)} KB` : null

  if (hasError) {
    return (
      <div className="flex items-center gap-2 text-xs text-neutral-400 bg-neutral-900/40 px-2.5 py-1.5 rounded-lg border border-neutral-700/50 my-1 min-w-[200px]">
        <span>⚠️</span>
        <span className="text-neutral-300 font-medium">{label || 'Media'}</span>
        <span className="text-neutral-500">{size ? `(${size})` : '(unavailable)'}</span>
        {reason && (
          <span className="text-neutral-500 truncate max-w-[220px]" title={reason}>— {reason}</span>
        )}
        <button
          type="button"
          onClick={() => { setHasError(false); setReason(null); setRetryKey(k => k + 1) }}
          className="text-accent hover:text-accent-hover text-[11px] underline ml-auto cursor-pointer"
        >
          Retry
        </button>
      </div>
    )
  }

  if (msg.type === 'image' || msg.type === 'sticker') {
    return (
      <a href={src} target="_blank" rel="noreferrer" className="block">
        <img
          key={retryKey}
          src={srcWithRetry}
          alt={label}
          loading="lazy"
          onError={explainFailure}
          className={msg.type === 'sticker'
            ? 'w-32 h-32 object-contain my-1'
            : 'rounded-lg max-w-[320px] max-h-[340px] object-cover my-1'}
        />
      </a>
    )
  }

  if (msg.type === 'video') {
    return (
      <video
        key={retryKey}
        src={srcWithRetry}
        controls
        preload="metadata"
        onError={explainFailure}
        className="rounded-lg max-w-[320px] max-h-[340px] my-1"
      />
    )
  }

  if (msg.type === 'audio' || msg.type === 'voice') {
    return (
      <div className="my-1 min-w-[240px]">
        <audio
          key={retryKey}
          src={srcWithRetry}
          controls
          preload="metadata"
          onError={explainFailure}
          className="w-full h-9"
        />
        <span className="text-[10px] text-neutral-500">
          {msg.pending ? 'Sending voice note…' : msg.type === 'voice' ? 'Voice note' : 'Audio'}{size ? ` · ${size}` : ''}
        </span>
      </div>
    )
  }

  return (
    <a
      href={src}
      target="_blank"
      rel="noreferrer"
      className="flex items-center gap-2 py-1 text-xs text-neutral-400 hover:text-accent transition-colors"
    >
      <span>📄</span>
      <span>{label}</span>
      {size && <span className="text-neutral-600">{size}</span>}
    </a>
  )
}

function MessageBubble({ msg, prevMsg, isGroupChat }) {
  const isMe = msg.is_from_me
  // An album has no media of its own; its body already says what it holds.
  const isMedia = !['text', 'reaction', 'unknown', 'album', 'location', 'contact', 'deleted']
    .includes(msg.type)
  const mediaLabels = {
    image: 'Photo', video: 'Video', doc: 'Document',
    audio: 'Audio', voice: 'Voice note', sticker: 'Sticker',
  }
  // Only groups need a sender label; in a one-to-one chat there is exactly one
  // other person and naming them above every bubble is noise.
  // Coerced: is_from_me is SQLite's 0/1, and `a && b && 0` evaluates to 0,
  // which React happily renders as a literal "0" above the bubble.
  const showSender = Boolean(
    isGroupChat && !isMe && msg.from_jid &&
    (!prevMsg || prevMsg.from_jid !== msg.from_jid || prevMsg.is_from_me)
  )
  // Fall back to the number only when WhatsApp has given us no name for them.
  const senderLabel = msg.from_name || msg.from_jid?.split('@')[0]

  return (
    <div className={`flex flex-col ${isMe ? 'items-end' : 'items-start'} mb-1 group`}>
      {showSender && (
        <span className="text-[11px] text-accent/70 font-medium ml-1 mb-0.5">{senderLabel}</span>
      )}
      <div className="relative">
        <div className={`max-w-[480px] px-3 py-1.5 text-[13px] leading-relaxed rounded-2xl
          ${isMe
            ? 'bg-accent/20 text-neutral-100 rounded-br-sm'
            : 'bg-neutral-800 text-neutral-200 rounded-bl-sm'
          }`}>
          {/* Media renders whenever the message has any, not only when it
              lacks a caption — a captioned photo used to show its caption and
              nothing else. Images, video and audio play in place; anything
              else falls back to a labelled link. */}
          {isMedia && <MediaBlock msg={msg} label={mediaLabels[msg.type] || msg.type} />}
          {msg.body && <p className="whitespace-pre-wrap break-words">{msg.body}</p>}
          {msg.type === 'album' && msg.children_available === 0 && (
            <p className="text-[11px] text-neutral-500 mt-1">
              Not captured — these arrived before media was being kept, and WhatsApp
              no longer has them. Forwarding them from your phone brings them across.
            </p>
          )}
          <span className={`text-[10px] float-right ml-3 mt-1 ${isMe ? 'text-accent/40' : 'text-neutral-600'}`}>
            {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
        </div>
        {msg.reactions?.length > 0 && (
          <div className={`absolute -bottom-2.5 ${isMe ? 'right-2' : 'left-2'} flex gap-0.5`}>
            <div className="flex bg-neutral-700 rounded-full px-1.5 py-0.5 shadow-lg border border-neutral-600">
              {[...new Set(msg.reactions.map(r => r.emoji))].map((emoji, i) => {
                const count = msg.reactions.filter(r => r.emoji === emoji).length
                return (
                  <span key={i} className="text-xs leading-none" title={msg.reactions.filter(r => r.emoji === emoji).map(r => r.from?.split('@')[0]).join(', ')}>
                    {emoji}{count > 1 && <span className="text-[10px] text-neutral-400">{count}</span>}
                  </span>
                )
              })}
            </div>
          </div>
        )}
      </div>
      {msg.reactions?.length > 0 && <div className="h-2" />}
    </div>
  )
}

function DateSeparator({ date }) {
  return (
    <div className="flex items-center gap-3 my-4">
      <div className="flex-1 h-px bg-neutral-800" />
      <span className="text-[11px] text-neutral-600 font-medium">{date}</span>
      <div className="flex-1 h-px bg-neutral-800" />
    </div>
  )
}

function TabBar({ tabs, activeTab, onSelect, onCreate, onRename, onDelete }) {
  const [editing, setEditing] = useState(null)
  const [editName, setEditName] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [newName, setNewName] = useState('')
  const inputRef = useRef(null)

  useEffect(() => { if (editing && inputRef.current) inputRef.current.focus() }, [editing])

  const startRename = (tab) => {
    setEditing(tab.id)
    setEditName(tab.name)
  }

  const submitRename = () => {
    if (editName.trim() && editing) {
      onRename(editing, editName.trim())
    }
    setEditing(null)
  }

  const submitNew = () => {
    if (newName.trim()) {
      onCreate(newName.trim())
      setNewName('')
      setShowNew(false)
    }
  }

  return (
    <div className="flex items-center gap-1 px-3 py-2 border-b border-neutral-800 bg-neutral-900/50 overflow-x-auto"
      onDragOver={(e) => e.preventDefault()}
    >
      <button
        onClick={() => onSelect(null)}
        className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-all whitespace-nowrap
          ${!activeTab ? 'bg-accent/20 text-accent' : 'text-neutral-400 hover:text-white hover:bg-neutral-800'}`}
      >
        All Chats
      </button>
      {tabs.map(tab => (
        <div
          key={tab.id}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            const jid = e.dataTransfer.getData('text/plain')
            if (jid) {
              api(`/channels/${encodeURIComponent(jid)}`, { method: 'PATCH', body: { tab_id: tab.id } })
            }
          }}
        >
          {editing === tab.id ? (
            <input
              ref={inputRef}
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onBlur={submitRename}
              onKeyDown={(e) => { if (e.key === 'Enter') submitRename(); if (e.key === 'Escape') setEditing(null) }}
              className="px-3 py-1.5 text-xs bg-neutral-800 border border-accent rounded-lg outline-none w-24 text-white"
            />
          ) : (
            <button
              onClick={() => onSelect(tab.id)}
              onDoubleClick={() => startRename(tab)}
              className={`group/tab px-3 py-1.5 text-xs font-medium rounded-lg transition-all whitespace-nowrap flex items-center gap-1.5
                ${activeTab === tab.id ? 'bg-accent/20 text-accent' : 'text-neutral-400 hover:text-white hover:bg-neutral-800'}`}
            >
              <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: tab.color }} />
              {tab.name}
              {tab.channel_count > 0 && <span className="text-neutral-600">{tab.channel_count}</span>}
              <span
                onClick={(e) => { e.stopPropagation(); onDelete(tab.id) }}
                className="opacity-0 group-hover/tab:opacity-100 text-neutral-600 hover:text-red-400 ml-0.5 cursor-pointer"
              >
                x
              </span>
            </button>
          )}
        </div>
      ))}
      {showNew ? (
        <input
          autoFocus
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onBlur={() => { submitNew(); setShowNew(false) }}
          onKeyDown={(e) => { if (e.key === 'Enter') submitNew(); if (e.key === 'Escape') { setShowNew(false); setNewName('') } }}
          placeholder="Tab name..."
          className="px-3 py-1.5 text-xs bg-neutral-800 border border-neutral-700 rounded-lg outline-none w-24 text-white placeholder-neutral-600"
        />
      ) : (
        <button
          onClick={() => setShowNew(true)}
          className="px-2 py-1.5 text-neutral-600 hover:text-accent text-sm transition-colors"
          title="New tab"
        >
          +
        </button>
      )}
    </div>
  )
}

function SearchBar({ value, onChange }) {
  return (
    <div className="px-3 py-2">
      <div className="flex items-center gap-2 bg-neutral-800/60 rounded-lg px-3 py-2">
        <svg className="w-3.5 h-3.5 text-neutral-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
        <input
          type="text"
          value={value}
          onChange={onChange}
          placeholder="Search chats..."
          className="bg-transparent text-xs text-white placeholder-neutral-500 outline-none w-full"
        />
        {value && (
          <button onClick={() => onChange({ target: { value: '' } })} className="text-neutral-500 hover:text-white text-xs">
            x
          </button>
        )}
      </div>
    </div>
  )
}

function ChannelHeader({ channel, onRename }) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const displayName = channel.display_name || formatJid(channel.jid)
  const hasCustomName = !!channel.display_name

  const startEdit = () => {
    setName(channel.display_name || '')
    setEditing(true)
  }

  const save = () => {
    if (name.trim()) onRename(name.trim())
    setEditing(false)
  }

  return (
    <div className="px-5 py-3 border-b border-neutral-800 flex items-center gap-3 bg-neutral-900/20">
      <Avatar name={channel.display_name} jid={channel.jid} />
      <div className="min-w-0 flex-1">
        {editing ? (
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false) }}
            placeholder="Enter contact name..."
            className="bg-neutral-800 rounded-lg px-3 py-1 text-sm text-white outline-none focus:ring-1 focus:ring-accent/50 w-full max-w-xs"
          />
        ) : (
          <div className="flex items-center gap-2 group/name">
            <span className={`text-sm font-medium truncate ${hasCustomName ? 'text-neutral-200' : 'text-neutral-400'}`}>
              {displayName}
            </span>
            <button
              onClick={startEdit}
              className="opacity-0 group-hover/name:opacity-100 text-neutral-600 hover:text-accent transition-all"
              title="Rename contact"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
              </svg>
            </button>
          </div>
        )}
        <div className="text-[11px] text-neutral-500 font-mono truncate">{channel.jid}</div>
      </div>
    </div>
  )
}

export default function Workspace({ onLogout }) {
  const navigate = useNavigate()
  const [channels, setChannels] = useState([])
  const [tabs, setTabs] = useState([])
  const [activeTab, setActiveTab] = useState(null)
  const [activeJid, setActiveJid] = useState(null)
  const [messages, setMessages] = useState([])
  const [loadedJid, setLoadedJid] = useState(null)
  const activeJidRef = useRef(activeJid)
  activeJidRef.current = activeJid
  const channelLoadVersion = useRef(0)
  const [msgInput, setMsgInput] = useState('')
  const [waStatus, setWaStatus] = useState('close')
  const [waLinked, setWaLinked] = useState(true)
  const [syncingContacts, setSyncingContacts] = useState(false)
  const [syncNote, setSyncNote] = useState(null)
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef(null)
  const voice = useVoiceRecorder()
  const [search, setSearch] = useState('')
  const [sendError, setSendError] = useState(null)
  const [syncStats, setSyncStats] = useState({ channels: 0, messages: 0 })
  const [initialLoad, setInitialLoad] = useState(true)
  // History sync totals from the server, present only while one has happened.
  const [sync, setSync] = useState(null)
  const messagesEndRef = useRef(null)
  const messagePaneRef = useRef(null)
  const [olderState, setOlderState] = useState({ loading: false, exhausted: false })
  // Prepending older messages must not yank the view to the bottom, and must
  // keep the reader looking at the same message they were already reading.
  const pendingScrollRestore = useRef(null)
  // Whether the reader is at the newest message. While true, anything that
  // grows the pane (a new message, an image finishing loading) keeps them
  // there; once they scroll up to read, nothing yanks them back down.
  const pinnedToBottom = useRef(true)
  const inputRef = useRef(null)

  // One conversation can be addressed two ways, so an arriving message may
  // carry the @lid address while the open chat is keyed by its phone number.
  const openChannel = channels.find(c => c.jid === activeJid)
  const activeJids = useMemo(
    () => new Set([activeJid, ...(openChannel?.alt_jids || [])].filter(Boolean)),
    [activeJid, openChannel],
  )

  // Right after linking, WhatsApp's history sync makes the server send one
  // channel.update per chat, thousands in a burst. Refetching the whole chat
  // list for each one froze the page, so events only ask for a reload, and at
  // most one runs per window. A trailing reload still picks up the last event.
  const loadChannelsRef = useRef(null)
  const channelReloadTimer = useRef(null)
  const requestChannelReload = useCallback(() => {
    if (channelReloadTimer.current) return
    channelReloadTimer.current = setTimeout(() => {
      channelReloadTimer.current = null
      loadChannelsRef.current?.()
    }, CHANNEL_RELOAD_MS)
  }, [])
  useEffect(() => () => clearTimeout(channelReloadTimer.current), [])

  const { connected } = useWebSocket({
    onMessage: (data) => {
      if (activeJids.has(data.jid) || (data.canonical_jid && data.canonical_jid === activeJid)) {
        // The chat is also refetched on open, so guard against a double insert.
        setMessages(prev => prev.some(m => m.id === data.id) ? prev : [...prev, data])
      }
      requestChannelReload()
    },
    onStatus: (data) => setWaStatus(data.status),
    onChannelUpdate: requestChannelReload,
    onReconnect: () => {
      loadChannels()
      api('/auth/wa/status').then(data => setWaStatus(data.status)).catch(() => {})
      const jid = activeJidRef.current
      if (!jid) return
      // Merge rather than replace, so older pages the reader scrolled back to
      // stay where they are.
      api(`/channels/${encodeURIComponent(jid)}/messages?limit=${PAGE_SIZE}`)
        .then(msgs => {
          if (activeJidRef.current !== jid) return
          setMessages(previous => {
            const merged = new Map(previous.map(message => [message.id, message]))
            for (const message of msgs) merged.set(message.id, message)
            return [...merged.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
          })
        })
        .catch(() => {})
    },
  })

  const loadChannels = useCallback(() => {
    const version = ++channelLoadVersion.current
    const params = new URLSearchParams()
    if (activeTab) params.set('tab', activeTab)
    if (search) params.set('search', search)
    const qs = params.toString()
    api('/channels' + (qs ? `?${qs}` : ''))
      .then(data => {
        if (version !== channelLoadVersion.current) return
        setChannels(data)
        const totalMsgs = data.reduce((sum, c) => sum + (c.last_message ? 1 : 0), 0)
        setSyncStats({ channels: data.length, messages: totalMsgs })
        if (data.length > 0) setInitialLoad(false)
      })
      .catch(() => {})
  }, [activeTab, search])
  loadChannelsRef.current = loadChannels

  const loadTabs = () => api('/tabs').then(setTabs).catch(() => {})

  useEffect(() => {
    api('/auth/wa/status').then(data => {
      setWaStatus(data.status)
      setWaLinked(Boolean(data.linked))
      setSync(data.sync ?? null)
      // No account paired yet — there is nothing to sync, so send the user to
      // scan a QR. An unlinked server sits in `connecting` while it emits QR
      // codes, so checking the status alone would strand them on a sync screen
      // that never finishes.
      if (!data.linked) navigate('/connect')
    }).catch(() => navigate('/login'))
    loadTabs()
    // After 30s, stop showing loading even if no channels arrived
    const timeout = setTimeout(() => setInitialLoad(false), 30000)
    return () => clearTimeout(timeout)
  }, [])

  useEffect(() => {
    loadChannels()
    const interval = setInterval(loadChannels, 5000)
    return () => clearInterval(interval)
  }, [loadChannels])

  // A fresh link has no chats until the first history chunk lands, so an empty
  // list counts as syncing too, until the 30s initial-load timeout gives up.
  const syncing = waLinked && (Boolean(sync?.active) || (initialLoad && channels.length === 0))
  const syncProgress = typeof sync?.progress === 'number' ? sync.progress : null

  // The server does not push sync totals, so ask while a sync is running.
  useEffect(() => {
    if (!syncing) return
    const interval = setInterval(() => {
      api('/auth/wa/status')
        .then(data => { setWaStatus(data.status); setSync(data.sync ?? null) })
        .catch(() => {})
    }, 2000)
    return () => clearInterval(interval)
  }, [syncing])

  const PAGE_SIZE = 50

  useEffect(() => {
    setLoadedJid(null)
    setMessages([])
    if (!activeJid) return
    let active = true
    const controller = new AbortController()
    setOlderState({ loading: false, exhausted: false })
    pendingScrollRestore.current = null
    pinnedToBottom.current = true
    api(`/channels/${encodeURIComponent(activeJid)}/messages?limit=${PAGE_SIZE}`, { signal: controller.signal })
      .then(msgs => {
        if (!active) return
        setMessages(previous => {
          const fetched = new Map(msgs.map(message => [message.id, message]))
          for (const message of previous) if (!fetched.has(message.id)) fetched.set(message.id, message)
          return [...fetched.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        })
        setLoadedJid(activeJid)
        setOlderState({ loading: false, exhausted: msgs.length < PAGE_SIZE })
      })
      .catch(() => { if (active) setMessages([]) })
    return () => { active = false; controller.abort() }
  }, [activeJid])

  const onConversationRead = useCallback((jid, state) => {
    // Invalidate an older in-flight sidebar request before applying the ack.
    channelLoadVersion.current++
    setChannels(previous => previous.map(channel => channel.jid === jid
      ? { ...channel, unread_count: state.unread_count, unread_known: true,
          unread_lower_bound: state.unread_count, marked_unread: false, unread_mentions: state.unread_mentions }
      : channel))
  }, [])
  const latestMessage = messages[messages.length - 1]
  useConversationRead({ jid: activeJid, ready: loadedJid === activeJid && Boolean(openChannel),
    messageId: latestMessage?.id, timestamp: latestMessage?.timestamp, onRead: onConversationRead })

  // Without this the console only ever showed the newest 50 messages, so a
  // chat with years of history looked like it began a few weeks ago.
  const loadOlder = useCallback(async () => {
    if (!activeJid || olderState.loading || olderState.exhausted) return
    const oldest = messages[0]
    if (!oldest) return

    const requestedJid = activeJid
    setOlderState(s => ({ ...s, loading: true }))
    const pane = messagePaneRef.current
    pendingScrollRestore.current = pane ? pane.scrollHeight - pane.scrollTop : null

    try {
      const older = await api(
        `/channels/${encodeURIComponent(activeJid)}/messages` +
        `?limit=${PAGE_SIZE}&before=${encodeURIComponent(oldest.timestamp)}`
      )
      if (activeJidRef.current !== requestedJid) return
      setMessages(prev => {
        const seen = new Set(prev.map(m => m.id))
        return [...older.reverse().filter(m => !seen.has(m.id)), ...prev]
      })
      setOlderState({ loading: false, exhausted: older.length < PAGE_SIZE })
    } catch (_) {
      if (activeJidRef.current !== requestedJid) return
      pendingScrollRestore.current = null
      setOlderState(s => ({ ...s, loading: false }))
    }
  }, [activeJid, messages, olderState.loading, olderState.exhausted])

  // Past the start of what we hold, ask the phone for more. WhatsApp keeps the
  // rest of the history there and only sends it when asked, which is what
  // WhatsApp Web does when you scroll beyond its own cache.
  const fetchOlderFromWhatsApp = useCallback(async () => {
    if (!activeJid || olderState.loading) return
    const requestedJid = activeJid
    setOlderState(s => ({ ...s, loading: true, fetching: true }))
    try {
      await api(`/channels/${encodeURIComponent(activeJid)}/history`, {
        method: 'POST',
        body: { count: 200 },
      })
      // The phone answers out of band; give it a moment, then look again.
      await new Promise(r => setTimeout(r, 4000))
      if (activeJidRef.current !== requestedJid) return
      const older = await api(
        `/channels/${encodeURIComponent(activeJid)}/messages` +
        `?limit=${PAGE_SIZE}&before=${encodeURIComponent(messages[0]?.timestamp || new Date().toISOString())}`
      )
      if (activeJidRef.current !== requestedJid) return
      if (older.length > 0) {
        setMessages(prev => {
          const seen = new Set(prev.map(m => m.id))
          return [...older.reverse().filter(m => !seen.has(m.id)), ...prev]
        })
        setOlderState({ loading: false, exhausted: false, fetching: false })
      } else {
        setOlderState({ loading: false, exhausted: true, fetching: false, noneLeft: true })
      }
    } catch (err) {
      if (activeJidRef.current !== requestedJid) return
      setOlderState(s => ({ ...s, loading: false, fetching: false, error: err.message }))
    }
  }, [activeJid, messages, olderState.loading])

  useEffect(() => {
    const pane = messagePaneRef.current
    if (pendingScrollRestore.current !== null && pane) {
      // Put the previously-read message back under the cursor.
      pane.scrollTop = pane.scrollHeight - pendingScrollRestore.current
      pendingScrollRestore.current = null
      return
    }
    // Your own message always brings you down to it, as WhatsApp does.
    if (messages[messages.length - 1]?.is_from_me) pinnedToBottom.current = true
    // Jump, do not animate: a smooth scroll starts from the top of a freshly
    // opened chat, passes the "near the top" trigger on its way down, and loads
    // an older page that then holds the view halfway up the conversation.
    if (pinnedToBottom.current && pane) pane.scrollTop = pane.scrollHeight
  }, [messages])

  const keepPinned = () => {
    const pane = messagePaneRef.current
    if (pinnedToBottom.current && pane) pane.scrollTop = pane.scrollHeight
  }

  useEffect(() => {
    if (activeJid && inputRef.current) inputRef.current.focus()
  }, [activeJid])

  const handleSend = async (e) => {
    e.preventDefault()
    if (!msgInput.trim() || !activeJid) return
    setSendError(null)
    const text = msgInput
    setMsgInput('')

    // Show it straight away under a placeholder id. WhatsApp echoes the message
    // back over the WebSocket carrying its real id, so adopt that id as soon as
    // the send returns — otherwise the echo reads as a different message and
    // the same bubble is drawn twice.
    const tempId = `pending-${Date.now()}`
    setMessages(prev => [...prev, {
      id: tempId,
      jid: activeJid,
      from_jid: 'me',
      body: text,
      type: 'text',
      timestamp: new Date().toISOString(),
      is_from_me: 1,
      reactions: [],
      pending: true,
    }])

    try {
      const res = await api('/send', { method: 'POST', body: { jid: activeJid, message: text } })
      adoptSentId(tempId, res.messageId)
    } catch (err) {
      dropPending(tempId, err)
    }
  }

  const adoptSentId = (tempId, messageId) => {
    setMessages(prev => {
      // The echo can beat the HTTP response; if it already arrived, the
      // placeholder is simply redundant.
      if (messageId && prev.some(m => m.id === messageId)) {
        return prev.filter(m => m.id !== tempId)
      }
      return prev.map(m => (
        m.id === tempId ? { ...m, id: messageId || m.id, pending: false } : m
      ))
    })
  }

  // Nothing was sent, so stop showing it as though it had been.
  const dropPending = (tempId, err) => {
    setMessages(prev => {
      const dropped = prev.find(m => m.id === tempId)
      if (dropped?.localUrl) URL.revokeObjectURL(dropped.localUrl)
      return prev.filter(m => m.id !== tempId)
    })
    setSendError(err.message)
    setTimeout(() => setSendError(null), 5000)
  }

  const handleVoiceStart = async () => {
    setSendError(null)
    try {
      await voice.start()
    } catch (err) {
      setSendError(err.name === 'NotAllowedError'
        ? 'Microphone access is blocked. Allow it in the browser\'s site settings.'
        : `Could not start recording: ${err.message}`)
      setTimeout(() => setSendError(null), 5000)
    }
  }

  // Same placeholder-then-adopt pattern as text. The server converts whatever
  // the browser recorded (webm, ogg or mp4) into the Ogg/Opus voice note
  // phones expect, so the recording is sent as it is.
  const handleVoiceSend = async () => {
    const jid = activeJid
    const blob = await voice.stop()
    if (!blob || !jid) return
    setSendError(null)

    const tempId = `pending-${Date.now()}`
    setMessages(prev => [...prev, {
      id: tempId,
      jid,
      from_jid: 'me',
      body: null,
      type: 'voice',
      timestamp: new Date().toISOString(),
      is_from_me: 1,
      reactions: [],
      pending: true,
      localUrl: URL.createObjectURL(blob),
    }])

    try {
      const params = new URLSearchParams({ to: jid, voice: 'true', mimetype: blob.type })
      const res = await fetch(`/api/media/send?${params}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      })
      const data = await res.json().catch(() => ({ error: res.statusText }))
      if (!res.ok) throw new Error(data.error || 'Voice note failed to send')
      adoptSentId(tempId, data.messageId)
    } catch (err) {
      dropPending(tempId, err)
    }
  }

  // Switching chats mid-recording would send the note to the wrong person.
  useEffect(() => { voice.cancel() }, [activeJid, voice.cancel])

  // Upload straight to /media/send as raw bytes; the server takes the metadata
  // from the query string, so there is no multipart handling on either side.
  const handleAttach = async (file) => {
    if (!file || !activeJid) return
    setSendError(null)
    setUploading(true)
    try {
      const params = new URLSearchParams({ to: activeJid, filename: file.name })
      if (file.type) params.set('mimetype', file.type)
      const res = await fetch(`/api/media/send?${params}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error(err.error || 'Upload failed')
      }
    } catch (err) {
      setSendError(err.message)
      setTimeout(() => setSendError(null), 5000)
    }
    setUploading(false)
    if (fileRef.current) fileRef.current.value = ''
  }

  const handleCreateTab = async (name) => {
    await api('/tabs', { method: 'POST', body: { name } })
    loadTabs()
  }

  const handleRenameTab = async (id, name) => {
    await api(`/tabs/${id}`, { method: 'PATCH', body: { name } })
    loadTabs()
  }

  const handleDeleteTab = async (id) => {
    await api(`/tabs/${id}`, { method: 'DELETE' })
    if (activeTab === id) setActiveTab(null)
    loadTabs()
    loadChannels()
  }

  const handleDrop = async (e, tabId) => {
    e.preventDefault()
    const jid = e.dataTransfer.getData('text/plain')
    if (!jid) return
    await api(`/channels/${encodeURIComponent(jid)}`, { method: 'PATCH', body: { tab_id: tabId } }).catch(() => {})
    loadChannels()
    loadTabs()
  }

  const activeChannel = channels.find(c => c.jid === activeJid)

  // Group messages by date
  const groupedMessages = messages.reduce((acc, msg) => {
    const date = new Date(msg.timestamp).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
    if (!acc.length || acc[acc.length - 1].date !== date) {
      acc.push({ date, messages: [] })
    }
    acc[acc.length - 1].messages.push(msg)
    return acc
  }, [])

  return (
    <div className="flex flex-col h-screen bg-bg">
      {/* Top bar */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-neutral-800 bg-neutral-900/30">
        <div className="flex items-center gap-3">
          <span className="font-mono font-bold text-accent text-base tracking-tight">wpp</span>
          {waStatus !== 'open' && (
            <div className="flex items-center gap-1.5 bg-yellow-950/60 border border-yellow-900/40 rounded-full px-2.5 py-1">
              <span className="w-1.5 h-1.5 rounded-full bg-yellow-500 animate-pulse" />
              <span className="text-yellow-400 text-[11px]">
                {!waLinked ? 'Not linked' : waStatus === 'connecting' ? 'Syncing...' : 'Disconnected'}
              </span>
            </div>
          )}
          {waStatus === 'open' && (
            <div className="flex items-center gap-1.5">
              <span className={`w-1.5 h-1.5 rounded-full bg-accent ${syncing ? 'animate-pulse' : ''}`} />
              <span className="text-neutral-500 text-[11px]">
                {syncing ? `Connected, syncing history${syncProgress !== null ? ` ${syncProgress}%` : '...'}` : 'Connected'}
              </span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={async () => {
              setSyncingContacts(true)
              try {
                const r = await api('/admin/resolve-contacts', { method: 'POST' })
                setSyncNote(r.gained > 0 ? `+${r.gained} names` : 'no new names')
              } catch (err) {
                setSyncNote(err.message)
              }
              setSyncingContacts(false)
              loadChannels()
              setTimeout(() => setSyncNote(null), 6000)
            }}
            disabled={syncingContacts || waStatus !== 'open'}
            title="Ask WhatsApp to resend your contact names"
            className="text-xs text-neutral-500 hover:text-accent disabled:opacity-40 transition-colors px-2 py-1 rounded hover:bg-neutral-800"
          >
            {syncingContacts ? 'Syncing contacts…' : syncNote || 'Sync contacts'}
          </button>
          {waStatus !== 'open' && (
            <Link to="/connect" className="text-xs text-yellow-400 hover:text-yellow-300 transition-colors px-2 py-1 rounded hover:bg-neutral-800">
              Link Device
            </Link>
          )}
          <Link to="/whitelist" className="text-xs text-neutral-500 hover:text-accent transition-colors px-2 py-1 rounded hover:bg-neutral-800" title="Who API keys may message">Allow list</Link>
          <Link to="/autoreply" className="text-xs text-neutral-500 hover:text-accent transition-colors px-2 py-1 rounded hover:bg-neutral-800" title="Rule-based automatic replies">Auto-reply</Link>
          <Link to="/tokens" className="text-xs text-neutral-500 hover:text-accent transition-colors px-2 py-1 rounded hover:bg-neutral-800">
            API Keys
          </Link>
          <button
            onClick={onLogout}
            className="text-xs text-neutral-500 hover:text-red-400 transition-colors px-2 py-1 rounded hover:bg-neutral-800"
          >
            Logout
          </button>
        </div>
      </div>

      {/* Tab bar */}
      <TabBar
        tabs={tabs}
        activeTab={activeTab}
        onSelect={setActiveTab}
        onCreate={handleCreateTab}
        onRename={handleRenameTab}
        onDelete={handleDeleteTab}
      />

      {/* Main content */}
      <div className="flex flex-1 min-h-0">
        {/* Channel sidebar */}
        <div className="w-72 border-r border-neutral-800 flex flex-col flex-shrink-0 bg-neutral-900/20"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => handleDrop(e, activeTab)}
        >
          <SearchBar value={search} onChange={(e) => setSearch(e.target.value)} />
          {channels.some(channel => channel.unread_known === false) && (
            <p className="px-3 pb-2 text-[10px] text-neutral-500">Some chats have no synced read state yet.</p>
          )}
          <div className="flex-1 overflow-y-auto">
            {channels.length === 0 && (
              <div className="px-4 py-8 text-center">
                {initialLoad ? (
                  <>
                    <div className="w-6 h-6 border-2 border-accent/30 border-t-accent rounded-full animate-spin mx-auto mb-3" />
                    <p className="text-neutral-500 text-xs">Syncing chats...</p>
                    {syncStats.channels > 0 && (
                      <p className="text-neutral-600 text-[11px] mt-1">{syncStats.channels} found</p>
                    )}
                  </>
                ) : (
                  <p className="text-neutral-600 text-xs">
                    {search ? 'No matches' : 'No chats yet'}
                  </p>
                )}
              </div>
            )}
            {channels.map(ch => (
              <ChannelRow
                key={ch.jid}
                channel={ch}
                active={ch.jid === activeJid}
                onClick={() => setActiveJid(ch.jid)}
                onDragStart={(e) => e.dataTransfer.setData('text/plain', ch.jid)}
              />
            ))}
          </div>
        </div>

        {/* Message area */}
        <div className="flex-1 flex flex-col bg-bg">
          {activeJid && activeChannel ? (
            <>
              {/* Channel header */}
              <ChannelHeader channel={activeChannel} onRename={(name) => {
                api(`/channels/${encodeURIComponent(activeChannel.jid)}`, { method: 'PATCH', body: { display_name: name } })
                  .then(() => loadChannels())
                  .catch(() => {})
              }} />

              {/* Messages */}
              <div
                ref={messagePaneRef}
                onScroll={(e) => {
                  const pane = e.currentTarget
                  pinnedToBottom.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80
                  if (pane.scrollTop < 120) loadOlder()
                }}
                // Images and videos arrive after the jump to the bottom and push
                // the newest message out of view unless the pane follows them.
                onLoadCapture={keepPinned}
                onLoadedMetadataCapture={keepPinned}
                className="flex-1 overflow-y-auto px-5 py-3"
              >
                {!olderState.exhausted && (
                  <div className="text-center py-2">
                    <button
                      type="button"
                      onClick={loadOlder}
                      disabled={olderState.loading}
                      className="text-[11px] text-neutral-500 hover:text-accent disabled:opacity-40 transition-colors"
                    >
                      {olderState.loading ? 'Loading older messages…' : 'Load older messages'}
                    </button>
                  </div>
                )}
                {olderState.exhausted && messages.length > 0 && (
                  <div className="text-center py-2">
                    {olderState.noneLeft ? (
                      <p className="text-[11px] text-neutral-700">
                        Start of this conversation — WhatsApp has nothing older
                      </p>
                    ) : (
                      <button
                        type="button"
                        onClick={fetchOlderFromWhatsApp}
                        disabled={olderState.loading}
                        title="Request older messages from your phone"
                        className="text-[11px] text-neutral-500 hover:text-accent disabled:opacity-40 transition-colors"
                      >
                        {olderState.fetching
                          ? 'Asking your phone for older messages…'
                          : 'Fetch older history from WhatsApp'}
                      </button>
                    )}
                    {olderState.error && (
                      <p className="text-[11px] text-red-400 mt-1">{olderState.error}</p>
                    )}
                  </div>
                )}
                {groupedMessages.map((group) => (
                  <div key={group.date}>
                    <DateSeparator date={group.date} />
                    {group.messages.map((msg, i) => (
                      <MessageBubble
                        key={msg.id}
                        msg={msg}
                        prevMsg={group.messages[i - 1]}
                        isGroupChat={Boolean(activeJid?.endsWith('@g.us'))}
                      />
                    ))}
                  </div>
                ))}
                <div ref={messagesEndRef} />
              </div>

              {/* Input area */}
              <div className="border-t border-neutral-800 bg-neutral-900/20">
                {sendError && (
                  <div className="px-5 py-1.5 text-xs text-red-400 bg-red-950/30">{sendError}</div>
                )}
                {voice.recording ? (
                  <div className="px-5 py-3 flex items-center gap-3">
                    <button
                      type="button"
                      onClick={voice.cancel}
                      title="Discard the recording"
                      aria-label="Discard the recording"
                      className="text-neutral-500 hover:text-red-400 transition-colors flex-shrink-0"
                    >
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8}
                          d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3M4 7h16" />
                      </svg>
                    </button>
                    <div className="flex-1 flex items-center gap-2.5 bg-neutral-800/60 rounded-xl px-4 py-2.5">
                      <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                      <span className="font-mono text-sm text-neutral-200 tabular-nums">{formatElapsed(voice.elapsed)}</span>
                      <span className="text-xs text-neutral-500">Recording voice note…</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleVoiceSend}
                      className="bg-accent hover:bg-emerald-400 text-black rounded-xl px-5 py-2.5 text-sm font-semibold transition-all"
                    >
                      Send
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleSend} className="px-5 py-3 flex items-center gap-3">
                    <input
                      ref={fileRef}
                      type="file"
                      className="hidden"
                      onChange={(e) => handleAttach(e.target.files?.[0])}
                    />
                    <button
                      type="button"
                      onClick={() => fileRef.current?.click()}
                      disabled={uploading}
                      title="Attach a photo, video, audio file or document"
                      className="text-neutral-500 hover:text-accent disabled:opacity-40 transition-colors flex-shrink-0"
                    >
                      {uploading ? (
                        <span className="text-xs">Sending…</span>
                      ) : (
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8}
                            d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
                        </svg>
                      )}
                    </button>
                    {voiceRecordingSupported && (
                      <button
                        type="button"
                        onClick={handleVoiceStart}
                        disabled={uploading}
                        title="Record a voice note"
                        aria-label="Record a voice note"
                        className="text-neutral-500 hover:text-accent disabled:opacity-40 transition-colors flex-shrink-0"
                      >
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8}
                            d="M12 15a3 3 0 003-3V6a3 3 0 10-6 0v6a3 3 0 003 3zm6-3a6 6 0 01-12 0m6 6v3m-3 0h6" />
                        </svg>
                      </button>
                    )}
                    <input
                      ref={inputRef}
                      type="text"
                      value={msgInput}
                      onChange={(e) => setMsgInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) handleSend(e) }}
                      placeholder="Type a message..."
                      className="flex-1 bg-neutral-800/60 rounded-xl px-4 py-2.5 text-sm text-white placeholder-neutral-500 outline-none focus:ring-1 focus:ring-accent/50 transition-all"
                    />
                    <button
                      type="submit"
                      disabled={!msgInput.trim()}
                      className="bg-accent hover:bg-emerald-400 disabled:opacity-30 disabled:hover:bg-accent text-black rounded-xl px-5 py-2.5 text-sm font-semibold transition-all"
                    >
                      Send
                    </button>
                  </form>
                )}
              </div>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-4">
              {syncing ? (
                <>
                  {/* Sync progress screen */}
                  <div className="w-16 h-16 rounded-2xl bg-accent/10 flex items-center justify-center">
                    <svg className="w-8 h-8 text-accent animate-spin" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                    </svg>
                  </div>
                  <div className="text-center">
                    <p className="text-neutral-300 text-sm font-medium mb-1">
                      {sync?.active ? 'Syncing your chats...'
                        : waStatus === 'open' ? 'Loading your chats...'
                        : 'Connecting to WhatsApp...'}
                    </p>
                    <p className="text-neutral-500 text-xs">
                      The first sync after linking can take a few minutes. Chats appear on the left as they arrive.
                    </p>
                  </div>
                  <div className="flex gap-6 mt-2">
                    <div className="text-center">
                      <p className="text-accent text-lg font-semibold font-mono">{syncStats.channels}</p>
                      <p className="text-neutral-600 text-[11px]">Chats</p>
                    </div>
                    <div className="text-center">
                      <p className="text-accent text-lg font-semibold font-mono">{sync?.messages ?? 0}</p>
                      <p className="text-neutral-600 text-[11px]">Messages received</p>
                    </div>
                    <div className="text-center">
                      <p className="text-accent text-lg font-semibold font-mono">{sync?.contacts ?? 0}</p>
                      <p className="text-neutral-600 text-[11px]">Contacts</p>
                    </div>
                  </div>
                  <div className="w-48 h-1 bg-neutral-800 rounded-full mt-2 overflow-hidden">
                    {syncProgress !== null ? (
                      <div className="h-full bg-accent/70 rounded-full transition-all duration-500" style={{ width: `${syncProgress}%` }} />
                    ) : (
                      <div className="h-full bg-accent/50 rounded-full animate-pulse" style={{ width: '60%' }} />
                    )}
                  </div>
                  {syncProgress !== null && (
                    <p className="text-neutral-600 text-[11px]">{syncProgress}% of history</p>
                  )}
                </>
              ) : initialLoad ? (
                <>
                  {/* Connected but still loading */}
                  <div className="w-16 h-16 rounded-2xl bg-accent/10 flex items-center justify-center">
                    <svg className="w-8 h-8 text-accent animate-spin" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                    </svg>
                  </div>
                  <p className="text-neutral-400 text-sm">Loading chats...</p>
                  {syncStats.channels > 0 && (
                    <p className="text-neutral-600 text-xs">{syncStats.channels} chats found</p>
                  )}
                </>
              ) : (
                <>
                  {/* Ready — select a chat */}
                  <div className="w-16 h-16 rounded-2xl bg-neutral-800/50 flex items-center justify-center">
                    <svg className="w-8 h-8 text-neutral-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                  </div>
                  <p className="text-neutral-500 text-sm">Select a conversation</p>
                  <p className="text-neutral-600 text-xs">{channels.length} chats available</p>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
