// Baileys 7.2 flushes its own event buffer after the local echo. Let it do
// that: a manual flush can release events another chat is still buffering.
export async function sendMessage(sock, jid, content, options) {
  return sock.sendMessage(jid, content, options)
}
