// Bracket the local observation with a stable provider history checkpoint.
export async function compareGmail(client, email, scope, localSnapshot) {
  const start = await client.getUserProfile();
  if (!start.historyId || !email || start.emailAddress.toLowerCase() !== email.toLowerCase()) throw new Error();
  const ids = new Set();
  const pages = new Set();
  let pageToken;
  do {
    const page = await client.listMessages({ includeSpamTrash: scope === 'mailbox-including-spam-trash',
      maxResults: 500, pageToken });
    for (const { id } of page.messages) {
      if (typeof id !== 'string' || !id || ids.has(id)) throw new Error();
      ids.add(id);
    }
    pageToken = page.nextPageToken;
    if (pageToken && pages.has(pageToken)) throw new Error();
    pages.add(pageToken);
  } while (pageToken);
  const local = localSnapshot();
  const end = await client.getUserProfile();
  if (end.historyId !== start.historyId || end.emailAddress !== start.emailAddress) throw new Error();
  return { ...local, providerIds: [...ids] };
}
