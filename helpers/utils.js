export function shuffle(array) {
  const a = array.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function drawCards(count = 3, cards) {
  const deck = shuffle(cards);
  const drawn = deck.slice(0, count).map(card => {
    const reversed = Math.random() < 0.35; // ~35% chance reversed
    return { ...card, reversed };
  });
  return drawn;
}

export function escapeForPrompt(s) {
  return s.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
}