import { useEffect, useRef, useState } from 'react'
import { api } from '../api/client'

const field = 'w-full min-w-0 mt-1 bg-neutral-800 rounded-lg px-3 py-2 text-sm text-white'
const caption = 'text-xs text-neutral-400'
const direct = /^\d+@(s\.whatsapp\.net|lid)$/

function ContactPicker({ query, change, choose, selected }) {
  const [search, setSearch] = useState(null)
  const term = query.trim()
  useEffect(() => {
    if (!term || selected) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const rows = await api('/channels?' + new URLSearchParams({ type: 'dm', search: term, limit: 12 }), { signal: controller.signal })
        if (!controller.signal.aborted) setSearch({ term, rows: rows.filter(row => direct.test(row.jid)) })
      } catch (err) {
        if (!controller.signal.aborted) setSearch({ term, error: err.message })
      }
    }, 200)
    return () => { clearTimeout(timer); controller.abort() }
  }, [term, selected])
  return <div>
    <label className={caption}>Contact name or phone number
      <input className={field} value={query} onChange={e => change(e.target.value)} />
    </label>
    {selected ? <p className={caption}>{selected.jid}</p> : term && <div className="mt-1 text-xs text-neutral-400">
      {search?.term !== term ? 'Searching…' : search.error ? <span role="alert">{search.error}</span>
        : search.rows.length ? search.rows.map(row => <button type="button" key={row.jid} onClick={() => choose(row)}
          className="block py-2 px-3 w-full text-left hover:bg-neutral-800 rounded">
          {row.display_name || row.jid} {row.display_name && <span className="text-neutral-500">{row.jid}</span>}
        </button>) : 'No matching contacts.'}
    </div>}
  </div>
}

function Transcript({ ruleset, sender }) {
  const [turns, setTurns] = useState([])
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const request = useRef(null)
  const bottom = useRef(null)
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (turns.length || pending) bottom.current?.scrollTo({ top: bottom.current.scrollHeight })
  }, [turns, pending])

  async function simulate(event) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || !sender || !ruleset || request.current) return
    const controller = new AbortController()
    request.current = controller
    setError('')
    setPending(text)
    try {
      const result = await api('/autoreply/conversation', {
        method: 'POST', signal: controller.signal,
        body: { ruleset_id: ruleset.id, sender, text, continuation: turns.at(-1)?.continuation },
      })
      if (controller.signal.aborted) return
      setTurns(previous => [...previous, { text, ...result }])
      setDraft('')
    } catch (err) {
      if (!controller.signal.aborted) setError(err.status === 429 ? 'Test limit reached. Try again in a minute.' : err.message)
    } finally {
      if (!controller.signal.aborted) { setPending(''); request.current = null }
    }
  }
  return <>
    <div ref={bottom} role="log" aria-label="Test transcript" className="my-4 max-h-80 overflow-y-auto space-y-3 break-words">
      {!turns.length && !pending && <p className="text-sm text-neutral-400">{ruleset ? 'Enter a sender message to start.' : 'Select a rule set to start.'}</p>}
      {turns.map(({ text, decision, continuation }) => <div key={continuation} className="space-y-1">
        <p className="ml-auto w-fit max-w-[90%] rounded-xl bg-neutral-800 px-3 py-2 whitespace-pre-wrap">{text}</p>
        {decision.reply ? <p className="w-fit max-w-[90%] rounded-xl bg-accent/10 text-neutral-100 px-3 py-2 whitespace-pre-wrap">{decision.reply}</p>
          : <p className="text-neutral-400">No reply · {decision.reason}</p>}
        <p className={caption}>{[decision.rule_id,
          decision.generated ? 'Generated' : decision.fallback ? 'Fallback · ' + decision.reason : decision.reply ? 'Fixed reply' : null,
          decision.delay_ms > 0 ? 'Queued for ' + Math.ceil(decision.delay_ms / 1000) + 's (simulated)' : null,
        ].filter(Boolean).join(' · ')}</p>
      </div>)}
      {pending && <div><p className="text-right whitespace-pre-wrap">{pending}</p><p className={caption}>Testing…</p></div>}
    </div>
    <form onSubmit={simulate} className="flex flex-wrap items-end gap-2">
      <label className={caption + ' grow min-w-0'}>Sender message
        <input className={field} value={draft} maxLength={4000} disabled={Boolean(pending)} onChange={e => setDraft(e.target.value)} />
      </label>
      <button disabled={!ruleset || !sender || !draft.trim() || Boolean(pending) || turns.length >= 40}
        className="rounded-lg bg-accent px-4 py-2 text-sm text-black font-semibold disabled:opacity-40">Test message</button>
    </form>
    {turns.length >= 40 && <p className={caption}>40 turns reached. Reset to start again.</p>}
    {error && <p role="alert" className="mt-2 text-sm text-red-400">{error}</p>}
  </>
}

export default function TestConversation({ ruleSets, enabled }) {
  const [choice, setChoice] = useState('')
  const [mode, setMode] = useState('unknown')
  const [query, setQuery] = useState('')
  const [contact, setContact] = useState(null)
  const [revision, setRevision] = useState(0)
  const active = ruleSets.find(row => row.active)
  const ruleSet = choice ? ruleSets.find(row => row.id === choice) : active
  const liveState = !ruleSet ? null : [
    enabled === false && 'global switch off',
    !ruleSet.active && 'inactive rule set',
    ruleSet.mode === 'off' && 'rule set off',
    ruleSet.mode === 'dry_run' && 'dry run',
  ].filter(Boolean).join(', ')
  const number = query.trim().replace(/[\s()-]/g, '')
  const sender = mode === 'unknown' ? 'unknown' : contact?.jid || (/^\+?\d{5,20}$/.test(number) ? number : null)
  return <section aria-label="Test conversation" className="rounded-xl border border-neutral-800 bg-neutral-900/50 p-4 sm:p-5 text-sm">
    <div className="flex items-center justify-between gap-3">
      <h2 className="font-semibold text-neutral-100">Test conversation</h2>
      <button onClick={() => setRevision(n => n + 1)} className="rounded px-2 py-1 text-neutral-300 hover:bg-neutral-800">Reset</button>
    </div>
    <p className={caption + ' mt-1'}>Isolated test. Only these turns count toward limits. Queued time is fast-forwarded. Nothing is sent.</p>
    <div className="mt-3 grid sm:grid-cols-2 gap-3">
      <label className={caption}>Test rule set
        <select value={choice} className={field} onChange={e => setChoice(e.target.value)}>
          <option value="">{active ? active.name + ' (active default)' : 'Select a rule set'}</option>
          {ruleSets.map(row => <option key={row.id} value={row.id}>{row.name}{row.active ? ' (active)' : ''}</option>)}
        </select>
      </label>
      <label className={caption}>Test sender
        <select value={mode} className={field} onChange={e => { setMode(e.target.value); setQuery(''); setContact(null) }}>
          <option value="unknown">Unknown sender</option><option value="contact">Contact or number</option>
        </select>
      </label>
      {mode === 'contact' && <ContactPicker query={query} selected={contact}
        change={value => { setContact(null); setQuery(value) }}
        choose={row => { setContact(row); setQuery(row.display_name || row.jid) }} />}
    </div>
    {liveState && <p className={caption + ' mt-2'}>Live sends are off ({liveState}). Isolated previews still work.</p>}
    <Transcript key={JSON.stringify([ruleSet?.id, ruleSet?.updated_at, sender, revision])} ruleset={ruleSet} sender={sender} />
  </section>
}
