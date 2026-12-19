/** Rank unit vectors and combine search result lists using reciprocal rank fusion. */
export function closestMessages(query: Float32Array, rows: Iterable<{ id: number; embedding: Buffer }>, limit: number): number[] {
  const best: Array<{ id: number; similarity: number }> = [];
  for (const { id, embedding } of rows) {
    if (embedding.length !== query.length * 4) throw new Error('Invalid stored embedding dimensions');
    let similarity = 0;
    // A DataView reads the stored little-endian floats at any Buffer offset without copying.
    const vector = new DataView(embedding.buffer, embedding.byteOffset, embedding.byteLength);
    for (let k = 0; k < query.length; k++) similarity += query[k] * vector.getFloat32(k * 4, true);
    if (!Number.isFinite(similarity)) throw new Error('Invalid stored embedding');
    const last = best[limit - 1];
    if (last && (similarity < last.similarity || (similarity === last.similarity && id >= last.id))) continue;
    const index = best.findIndex(item => similarity > item.similarity || (similarity === item.similarity && id < item.id));
    if (index >= 0) best.splice(index, 0, { id, similarity });
    else if (best.length < limit) best.push({ id, similarity });
    if (best.length > limit) best.pop();
  }
  return best.map(item => item.id);
}

export function fuseMessageRanks(lists: number[][], limit: number) {
  const scores = new Map<number, number>();
  for (const list of lists) {
    list.forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + index)));
  }
  return [...scores].sort(([a, x], [b, y]) => y - x || a - b).slice(0, limit);
}
