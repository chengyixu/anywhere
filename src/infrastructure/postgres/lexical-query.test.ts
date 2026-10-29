import test from 'node:test';
import assert from 'node:assert/strict';
import {hasCjk, substringPattern} from './lexical-query.js';

test('CJK text is matched as a substring, words are matched by the text index',()=>{
 assert.equal(hasCjk('落户'),true);
 assert.equal(hasCjk('出勤 attendance'),true);
 assert.equal(hasCjk('interview prep'),false);
});

test('a substring pattern matches the query literally',()=>{
 assert.equal(substringPattern('100%_done\\'),'%100\\%\\_done\\\\%');
});
