// Match a complete command. A quoted word, a subject before the command, or
// an object after "stop" can change its meaning entirely.
const commands = [
  /^(?:stop(?: it| replying| talking| (?:texting|messaging)(?: me)?)?|be quiet|keep quiet|stay silent|shut up|get lost|leave me alone|give me (?:some )?space)$/,
  /^(?:(?:do not|don't|dont) (?:reply|respond|message me|text me)(?: any ?more| again)?|no more (?:replies|messages))$/,
  /^(?:ab )?(?:b[au]s (?:kar|kr|karo|kro)(?: do)?|chup(?: (?:kar|kr|karo|kro|raho|rho|reh|rahen?|ho)(?: ja| jao)?)?|chup hojao?|khamosh(?: raho| ho jao)?|bolna band (?:kar|karo))$/,
  /^(?:(?:reply|jawab|message) (?:mat (?:do|dena|kar|karo)|na (?:do|dena|karo))|mat bolo)$/,
]
const banter = /^(?:lol|lmao|ha(?:ha)+|hehe|yaar|yar|bhai|bro|buddy|bot|please|thanks|shukriya|you(?:'re| are| silly)|tum|tu|tera|teri|apni)\b/u

export function asksForSilence(text) {
  if (typeof text !== 'string') return false
  const input = text.normalize('NFKC').trim().toLowerCase().replaceAll('’', "'")
    .replace(/^(?:please|plz)[,\s]+/, '')
  const parts = /^([^,.!?;:…—\n]+)([,.!?;:…—\n]*)([\s\S]*)$/u.exec(input)
  if (!parts) return false
  const [, head, punctuation, rest] = parts
  const politeQuestion = /^(?:could|can|would) you (?:please )?/
  if (punctuation.includes('?') && !politeQuestion.test(head)) return false
  const command = head.replace(politeQuestion, '').trim().replace(/\s+/g, ' ')
    .replace(/ (?:please|yaar|yar|bhai|bro)$/, '')
  if (!commands.some(pattern => pattern.test(command))) return false
  const tail = rest.trim()
  if (!tail) return true
  // An independent remark can follow an explicit dismissal. Quotation,
  // attribution, retraction or a new question makes the whole turn ambiguous.
  if (/[?"“”«»]/u.test(tail) || /\b(?:said|says|shouted|wrote|quoted|means?|matlab|kaha|bola|poocha|explain|translate|translation)\b/u.test(tail)) return false
  if (/\b(?:what|why|where|when|how|which|who|kya|kyun|kaise|batao|tell me|can you|could you|don't stop|keep (?:going|talking)|just kidding|never mind)\b/u.test(tail)) return false
  if (/^bas[.!]*$/u.test(tail) || banter.test(tail)) return true
  return command !== 'stop' && /[.!…]/u.test(punctuation)
}

// Compare complete replies. Keep meaningful punctuation, numbers and emoji
// (e.g. "2.5" and "25" are different answers).
export function replyKey(text) {
  const normalized = (text || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  return normalized.replace(/[.!。]+$/u, '').trim() || normalized
}

const ownerSubject = /^(?:(?:the )?(?:phone )?owner|he|she|they|i|main|mein|woh?|un(?:ko|hen))\b/
const englishState = /^(?:(?:is|am|are|'s|'m|'re|seems?(?: to be)?)\s*)?(?:(?:currently|probably|a (?:little|bit)|still|just)\s+)*(?:busy|away|unavailable|not (?:currently )?available|out of (?:the )?office|in a meeting|tied up)\b/
const urduState = /^(?:(?:abhi|filhaal|filhal|is waqt|thoda sa|thora sa|thora|thoda|thore|thode|zara|shayad)\s+)*(?:(?:busy|away|masroof|masruf)\s+(?:hain?|hun|hoon|hon|hu)|(?:available|free|dastiyab) (?:nahin?|nhi))\b/
const handoff = /^(?:(?:will|'ll) (?:reply|respond|get back to you)(?:\s+(?:soon|later|shortly|personally|when free))?|(?:baad (?:mein|main|me)|thori dair (?:mein|main|me)) (?:reply|jawab|baat) (?:kar|de)(?:enge|ein ge|ga| gi| ge|ega|egi))\b/

// Look for short declarative clauses in the assistant's voice. An addressed
// "you're busy", a conditional, and a question about someone else aren't claims.
export function unsupportedAvailability(text, ownerName) {
  const name = ownerName?.normalize('NFKC').trim().toLowerCase()
  const clauses = text.normalize('NFKC').toLowerCase().replaceAll('’', "'").match(/[^,;.!?\n]+[?]?/gu) || []
  return clauses.some(part => {
    if (part.endsWith('?') || /\b(?:aap|tum|you)\s*$/u.test(part.trim())) return false
    let clause = part.trim().replace(/^(?:sorry|looks like|it (?:looks|seems) like|i think|lagta hai(?: ke)?|shayad) +/, '')
    // "You're busy" and "if the owner is busy" concern the contact or a condition.
    let subject = ownerSubject.exec(clause)?.[0]
    if (name && (clause.startsWith(name + ' ') || clause.startsWith(name + "'"))) subject = name
    if (subject) clause = clause.slice(subject.length).trimStart()
    if (subject && englishState.test(clause)) return true
    // Subject-omitted templates commonly start with "busy right now" or "abhi busy hain".
    if (!subject && /^(?:busy|away|unavailable) (?:right now|at the moment)\b/.test(clause)) return true
    if (urduState.test(clause)) return true
    if (subject && /^(?:will|'ll) reply personally$/u.test(clause) && /\b(?:can't|cannot) share\b/i.test(text)) return false
    return handoff.test(clause)
  })
}

// Present-tense claims about a physical place or activity. Keep the expressions
// anchored to a clause so recalling someone's words isn't mistaken for being there.
const physicalEnglish = /^(?:(?:right now|currently) )?i(?:'m| am) (?:(?:currently|still|right now) )?(?:(?:at|in) (?:(?:the|my|an?|our) )?(?:office|work|home|school|meeting|class|hospital|clinic|airport|station|car|shop|studio)\b|(?:working from home|on my way to (?:work|school|the office)|driving|commuting)\b)/
const physicalUrdu = /^(?:(?:main|mein|mai|abhi|filhaal|filhal|is waqt|apne|apni) +)*(?:office|daftar|ghar|kaam|school|class|meeting|hospital|clinic|airport|station|dukaan|gari|gaari) +(?:mein|main|mai|me|par|per|pe) +(?:hi +)?(?:hoon|hun|hu|hon)\b/

export function claimsOwnerSituation(text) {
  const clauses = text.normalize('NFKC').toLowerCase().replaceAll('’', "'").split(/[,;.!?\n]+/u)
  return clauses.some(part => {
    const clause = part.trim().replace(/\s+/g, ' ')
    return physicalEnglish.test(clause) || physicalUrdu.test(clause)
  })
}
