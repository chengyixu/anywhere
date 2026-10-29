import test from 'node:test';
import assert from 'node:assert/strict';
import {fullTextQuery} from './lexical-query.js';

test('full-text normalization fixes only complete bullet lists',()=>{
 assert.equal(fullTextQuery('- 落户\n- 出勤\n- 两个公司的税务'),'落户 OR 出勤 OR 两个公司的税务');
 assert.equal(fullTextQuery('Panor Codex latest work'),'Panor Codex latest work');
 assert.equal(fullTextQuery('落户\nordinary prose'),'落户\nordinary prose');
 assert.equal(fullTextQuery('- 落户\nordinary prose'),'- 落户\nordinary prose');
 assert.equal(fullTextQuery('- 落户'),'- 落户');
 assert.equal(fullTextQuery('---'),'---');
});
