// The observer starts fresh delta enumerations independent of the collector's cursors.
export async function compareGraph(client, email, folders, snapshot) {
  if (!email || !folders.length || new Set(folders).size !== folders.length) throw new Error();
  const profile = await client.getUserProfile();
  if (profile.emailAddress?.toLowerCase() !== email.toLowerCase()) throw new Error();
  const providerIds = [];
  const checkpoints = new Map();
  for (const folder of folders) {
    const ids = new Set();
    const seen = new Set();
    let link;
    do {
      const page = await client.getDelta(folder, link);
      if (!Array.isArray(page.value)) throw new Error();
      for (const row of page.value) {
        if (typeof row.id !== 'string' || !row.id) throw new Error();
        if ('@removed' in row) ids.delete(row.id);
        else ids.add(row.id);
      }
      link = page['@odata.nextLink'];
      const delta = page['@odata.deltaLink'];
      if (Boolean(link) === Boolean(delta) || seen.has(link)) throw new Error();
      if (link) seen.add(link);
      else checkpoints.set(folder, delta);
    } while (link);
    for (const id of ids) providerIds.push(JSON.stringify([folder, id]));
  }
  const archive = snapshot();
  // A change after a folder's enumeration could straddle the SQLite snapshot.
  for (const [folder, link] of checkpoints) {
    const page = await client.getDelta(folder, link);
    if (!Array.isArray(page.value) || page.value.length || !page['@odata.deltaLink'] || page['@odata.nextLink']) throw new Error();
  }
  return { ...archive, providerIds: providerIds.sort() };
}
