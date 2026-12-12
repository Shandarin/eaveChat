export const pageSize = 50;

export function historyPage(messages, before) {
  const end = before ? messages.findIndex(message => message.id === before) : messages.length;
  return end < 0 ? null : messages.slice(Math.max(0, end - pageSize), end);
}
