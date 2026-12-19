import { expect, it } from 'vitest';
import { closestMessages } from './local-ranking.js';

it('orders tied and negative scores deterministically using little-endian slices at odd offsets', () => {
  function row(id:number, x:number, y:number) {
    const storage = Buffer.alloc(11, 0xff);
    const embedding = storage.subarray(1,9);
    embedding.writeFloatLE(x);
    embedding.writeFloatLE(y,4);
    return {id,embedding};
  }
  const rows = [row(7,-2,0),row(6,0,-8),row(5,0,2),row(4,0,2),row(3,0,2),row(2,1,-20)];
  const query = Float32Array.of(1,1);
  expect(closestMessages(query,rows,2)).toEqual([3,4]);
  expect(closestMessages(query,rows,6)).toEqual([3,4,5,7,6,2]);
  expect(closestMessages(query,rows,0)).toEqual([]);
  expect(() => closestMessages(query,[...rows,row(1,NaN,0)],1)).toThrow('Invalid stored embedding');
  expect(() => closestMessages(query,[{id:1,embedding:Buffer.alloc(7)}],1)).toThrow('dimensions');
});
