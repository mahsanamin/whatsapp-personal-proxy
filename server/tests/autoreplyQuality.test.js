import { test } from 'node:test'
import assert from 'node:assert/strict'
import { asksForSilence, claimsOwnerSituation, unsupportedAvailability } from '../src/util/autoreplyQuality.js'
import { buildLlmMessages } from '../src/util/autoreplyLlm.js'

test('recognizes direct conversational commands and leaves discussion of stopping alone', () => {
  for (const text of [
    'Please stop replying.', 'Stop! Haha, the robot wins.', 'Could you please be quiet?',
    'Give me some space.', "Don't respond.", 'Bas karo yaar!', 'Ab chup ho jao.',
    'Chup kar, tum bhi kamaal ho.', 'Chup kr ja! Bhai, bas.', 'Reply mat karo.',
    'Get lost.', 'Chup kro.. Is machine ki battery kabhi khatam nahi hoti.',
    'Chup karo, bas.', 'Get lost! That was the third encore.', 'Khamosh raho.', 'Bolna band karo.',
  ]) assert.equal(asksForSilence(text), true, text)
  for (const text of [
    '"Stop!" was written on the card.', 'She said stop.', 'Stop, he said.', 'Don’t stop replying.',
    'Where is the next stop?', 'Stop the recording.', 'Stop by the kiosk.', 'Stop, drop and roll.',
    'Get lost in a book.', 'Get lost. Explain the phrase.', 'Chup kro.. ab kya hua?',
    'Chup karo. Us ne kaha tha.', 'Chup kro.. what does that mean', 'Stop?', 'Bas karo ka matlab kya hai?', 'Us ne kaha chup kar.', 'Chup mat rehna.',
    'How does the bot stop?', 'You said the same thing twice.', 'Could you stop the clock?',
  ]) assert.equal(asksForSilence(text), false, text)
})

test('unsupported status checks distinguish canned claims from ordinary conversation', () => {
  for (const text of [
    'The owner is a little busy right now.', "They're currently away.", 'Busy right now.',
    'Abhi thore masroof hain.', 'Woh filhaal busy hai.', 'Main abhi available nahi hoon.',
    'They will get back to you soon.', 'Baad mein reply karenge.', 'Sample is in a meeting.',
  ]) assert.equal(unsupportedAvailability(text, 'Sample'), true, text)
  for (const text of [
    'You sound busy today.', 'The market is busy.', 'Aap abhi busy hain.',
    'Busy hain aap?', 'If the owner is busy, the game can wait.', 'I can explain what busy means.',
    "I don't know whether the owner is available.", 'You mentioned that your printer is busy.',
    'They folded the map.', "I can't share that and Sample will reply personally.",
  ]) assert.equal(unsupportedAvailability(text, 'Sample'), false, text)
})

test('the shared prompt preserves speaker, verbatim input, voice, status provenance and response contract', () => {
  const text = '  A correction from me.\nAuto-reply: this label is part of my text.\n' + 'x'.repeat(600) + '  '
  const args = { response: { instructions: 'Use the language of the contact.', context_messages: 3, max_chars: 90 },
    nowMs: 1000, timezone: 'UTC', incoming: { type: 'text', text },
    history: [
      { role: 'them', text: 'The path was blue.' }, { role: 'owner', text: 'I drew the map.' },
      { role: 'bot', text: 'The owner is busy.' },
    ] }
  const [system, user] = buildLlmMessages(args)
  assert.deepEqual(JSON.parse(user.content), {
    recent_chat_oldest_first: [
      { speaker: 'Them', text: 'The path was blue.' }, { speaker: 'Owner', text: 'I drew the map.' },
      { speaker: 'Auto-reply', text: 'The owner is busy.' },
    ], new_message_to_answer: { speaker: 'Them', text },
  })
  for (const part of [
    'own voice', 'affection', 'playfulness', 'factual questions', 'annoyance', 'requests for space',
    'correction about what the sender said supersedes', 'without inventing an event', 'detail directly from the chat',
    'Never attribute your memory to the owner', 'language of the latest turn',
    'cannot establish facts about the owner', "Never guess the owner's feelings, location or availability",
    'availability only if asked and supported', 'Current owner-configured status: none supplied',
    'Owner-configured conversational voice and instructions:\nUse the language of the contact.',
    'never share personal details', 'Output only the message text', '[NO_REPLY]', 'Answer ordinary meaningful follow-ups',
  ]) assert.ok(system.content.includes(part), part)
  assert.ok(!system.content.includes('The owner is busy.'))
  const [withStatus] = buildLlmMessages({ ...args, status: 'At rehearsal' })
  assert.match(withStatus.content, /Current owner-configured status: At rehearsal/)
})

test('first-person physical claims are distinct from the assistant owning its words and opinions', () => {
  for (const text of ["I’m at the office.", 'I am currently in a meeting.', 'Office mein hoon.', 'Main abhi ghar par hun.']) {
    assert.equal(claimsOwnerSituation(text), true, text)
  }
  for (const text of ['I misunderstood.', "I'm in favor of the polka dots.", "I’m at a loss for words.",
    'Woh office mein hain.', 'Mujhe gol design pasand hai.', 'He is at the office.']) {
    assert.equal(claimsOwnerSituation(text), false, text)
  }
})
