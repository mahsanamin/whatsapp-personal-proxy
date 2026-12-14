import assert from 'node:assert/strict'

export async function testConversation(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const jid = '15555550101@s.whatsapp.net'
  const requests = []
  const errors = []
  let slow
  let finish
  const started = new Promise(resolve => { slow = resolve })
  const release = new Promise(resolve => { finish = resolve })
  page.on('pageerror', err => errors.push(err.message))
  await page.route('**/api/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const json = (data, status = 200) => route.fulfill({ status, json: data })
    if (req.method() === 'GET') {
      switch (url.pathname) {
        case '/api/tokens':
        case '/api/autoreply/decisions':
        case '/api/autoreply/contacts': return json([])
        case '/api/auth/wa/status': return json({ linked: false })
        case '/api/autoreply/settings': return json({ enabled: false })
        case '/api/autoreply/rulesets': return json([
          { id: 'one', name: 'Paper replies', active: true, mode: 'dry_run' },
          { id: 'two', name: 'Second set', active: false, mode: 'live' },
        ])
        case '/api/channels':
          assert.equal(url.searchParams.get('type'), 'dm')
          return json(url.searchParams.get('search') === 'Paper' ? [{ display_name: 'Paper Fixture', jid }] : [])
      }
    }
    if (url.pathname === '/api/autoreply/conversation' && req.method() === 'POST') {
      const body = req.postDataJSON()
      requests.push(body)
      if (body.text === 'Try later') return json({ error: 'Rate limited' }, 429)
      if (body.text === 'Pending') { slow(); await release }
      const skip = body.text === 'Stop'
      const reply = body.text === 'Pending' ? 'Stale result' : body.continuation ? 'Press the crease.' : 'Fold the top edge.'
      return json({ continuation: 'turn-' + requests.length, match: { rule_id: 'wrong-rule', reply: null },
        decision: { rule_id: 'effective-fold', generated: !skip, action: skip ? 'skip' : 'would_send', reply: skip ? null : reply,
          delay_ms: !skip && body.continuation ? 30000 : 0, reason: skip ? 'llm_stop_requested' : 'llm' } }).catch(() => {})
    }
    errors.push(req.method() + ' ' + url.pathname)
    return json({ error: 'Unexpected request' }, 500)
  })
  try {
    await page.goto(baseUrl + '/autoreply')
    const panel = page.getByRole('region', { name: 'Test conversation' })
    const log = panel.getByRole('log')
    const send = async text => {
      await panel.getByLabel('Sender message').fill(text)
      await panel.getByRole('button', { name: 'Test message' }).click()
    }
    await panel.getByText('Live sends are off (global switch off, dry run). Isolated previews still work.').waitFor()
    assert.equal(await panel.getByLabel('Test rule set').locator('option:checked').textContent(), 'Paper replies (active default)')
    await send('Start')
    await log.getByText('Fold the top edge.', { exact: true }).waitFor()
    await log.getByText('effective-fold · Generated', { exact: true }).waitFor()
    assert.deepEqual(requests[0], { ruleset_id: 'one', sender: 'unknown', text: 'Start' })
    await send('Next')
    await log.getByText('Press the crease.').waitFor()
    await log.getByText(/Queued for 30s/).waitFor()
    assert.equal(requests[1].continuation, 'turn-1')
    await send('Stop')
    await log.getByText('No reply · llm_stop_requested').waitFor()
    await panel.getByRole('button', { name: 'Reset' }).click()
    assert.ok(!(await log.textContent()).includes('top edge'))
    await send('Pending')
    await started
    await panel.getByLabel('Test sender').selectOption('contact')
    await panel.getByLabel('Contact name or phone number').fill('Paper')
    await panel.getByRole('button', { name: /Paper Fixture/ }).click()
    finish()
    await send('Saved contact')
    await log.getByText('Fold the top edge.').waitFor()
    assert.deepEqual(requests.at(-1), { sender: jid, ruleset_id: 'one', text: 'Saved contact' })
    assert.ok(!(await log.textContent()).includes('Stale result'))
    await panel.getByLabel('Test rule set').selectOption('two')
    await panel.getByText('Live sends are off (global switch off, inactive rule set). Isolated previews still work.').waitFor()
    assert.ok(!(await log.textContent()).includes('Saved contact'))
    await panel.getByLabel('Contact name or phone number').fill('+1 (555) 555-0102')
    await send('Number')
    await log.getByText('Fold the top edge.').waitFor()
    assert.deepEqual(requests.at(-1), { sender: '+15555550102', ruleset_id: 'two', text: 'Number' })
    await send('Try later')
    await panel.getByRole('alert').filter({ hasText: 'Try again in a minute' }).waitFor()
    assert.equal(await panel.getByLabel('Sender message').inputValue(), 'Try later')
    assert.ok(await panel.evaluate(el => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth))
    assert.deepEqual(errors, [])
    console.log('PASS: mobile test conversation, named rule set and live status, generated reply, delay, skip, reset, stale response, contact and number, rate limit, simulation-only requests')
  } finally {
    finish()
    await page.close()
  }
}
