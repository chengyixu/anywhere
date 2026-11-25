import test from 'node:test';
import assert from 'node:assert/strict';
import {hasCjk, hasTrigramKey, substringPattern} from './lexical-query.js';

test('CJK text is matched as a substring, words are matched by the text index',()=>{
 assert.equal(hasCjk('落户'),true);
 assert.equal(hasCjk('出勤 attendance'),true);
 assert.equal(hasCjk('interview prep'),false);
});

test('hasTrigramKey detects whether pg_trgm can index an ILIKE substring pattern',()=>{
 assert.equal(hasTrigramKey('嗯'),false);
 assert.equal(hasTrigramKey('嗯。'),false);
 assert.equal(hasTrigramKey('菠萝'),false);
 assert.equal(hasTrigramKey('界%'),false);
 assert.equal(hasTrigramKey('你好。'),true);
 assert.equal(hasTrigramKey('你好吗'),true);
 assert.equal(hasTrigramKey('表演的话。'),true);
 assert.equal(hasTrigramKey('。嗯。'),true);
});

test('a substring pattern matches the query literally',()=>{
 assert.equal(substringPattern('100%_done\\'),'%100\\%\\_done\\\\%');
});
