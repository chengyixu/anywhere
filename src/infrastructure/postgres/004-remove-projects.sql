-- All memory belongs to the owner. Projects stop existing: a thread is one conversation, a binding is one
-- ingested Magpie gateway session, and access for non-administrators follows their subject, not a project list.

-- Parents: threads and sources lose their project parent, conversation routes hang under their connection,
-- runtime targets under their source.
UPDATE __SCHEMA__.resources r SET parent_id=NULL, data=r.data-'parentId'
 WHERE r.kind IN ('thread','source') AND r.parent_id IN (SELECT id FROM __SCHEMA__.resources WHERE kind='project');
UPDATE __SCHEMA__.resources r SET parent_id=r.data->'config'->>'connectionId', data=jsonb_set(r.data,'{parentId}',to_jsonb(r.data->'config'->>'connectionId'))
 WHERE r.kind='social' AND r.parent_id IN (SELECT id FROM __SCHEMA__.resources WHERE kind='project')
   AND EXISTS(SELECT 1 FROM __SCHEMA__.resources c WHERE c.id=r.data->'config'->>'connectionId');
UPDATE __SCHEMA__.resources r SET parent_id=r.data->'config'->>'sourceId', data=jsonb_set(r.data,'{parentId}',to_jsonb(r.data->'config'->>'sourceId'))
 WHERE r.kind='workspace' AND r.parent_id IN (SELECT id FROM __SCHEMA__.resources WHERE kind='project')
   AND EXISTS(SELECT 1 FROM __SCHEMA__.resources s WHERE s.id=r.data->'config'->>'sourceId' AND s.kind='source');
UPDATE __SCHEMA__.resources r SET parent_id=NULL, data=r.data-'parentId'
 WHERE r.parent_id IN (SELECT id FROM __SCHEMA__.resources WHERE kind='project');
UPDATE __SCHEMA__.resources SET data=jsonb_set(data,'{config}',(data->'config')-'projectId') WHERE data->'config' ? 'projectId';

-- Columns. Dropping a column drops the indexes and keys that name it.
ALTER TABLE __SCHEMA__.attachments DROP COLUMN project_id;
ALTER TABLE __SCHEMA__.bindings DROP COLUMN project_id;
ALTER TABLE __SCHEMA__.bindings ALTER COLUMN source_id DROP NOT NULL;
ALTER TABLE __SCHEMA__.bindings ADD COLUMN sync_signature text;
ALTER TABLE __SCHEMA__.context DROP COLUMN project_id;
ALTER TABLE __SCHEMA__.runs DROP COLUMN project_id;
ALTER TABLE __SCHEMA__.social_routes DROP COLUMN project_id;
ALTER TABLE __SCHEMA__.social_media DROP COLUMN project_id;

-- A consumer keeps the earliest position it held in any project, so nothing is skipped.
CREATE TABLE __SCHEMA__.cursors_next AS SELECT owner_id,subject_id,consumer,min(sequence) AS sequence FROM __SCHEMA__.cursors GROUP BY owner_id,subject_id,consumer;
DROP TABLE __SCHEMA__.cursors;
ALTER TABLE __SCHEMA__.cursors_next RENAME TO cursors;
ALTER TABLE __SCHEMA__.cursors ALTER COLUMN owner_id SET NOT NULL, ALTER COLUMN subject_id SET NOT NULL, ALTER COLUMN consumer SET NOT NULL, ALTER COLUMN sequence SET NOT NULL;
ALTER TABLE __SCHEMA__.cursors ADD PRIMARY KEY(owner_id,subject_id,consumer);

CREATE INDEX ON __SCHEMA__.context(owner_id,sequence);
CREATE INDEX ON __SCHEMA__.context(owner_id,thread_id,sequence);
CREATE INDEX ON __SCHEMA__.attachments(owner_id,thread_id);

-- Stored documents. Context documents are not rewritten: updating every row of the evidence table would re-extract
-- both full-text indexes for each row; the API boundary drops the retired key when it reads them.
UPDATE __SCHEMA__.tokens SET principal=principal-'projectIds' WHERE principal ? 'projectIds';
UPDATE __SCHEMA__.runs SET data=data-'projectId', principal=principal-'projectIds' WHERE data ? 'projectId' OR principal ? 'projectIds';
UPDATE __SCHEMA__.attachments SET data=data-'projectId' WHERE data ? 'projectId';
UPDATE __SCHEMA__.bindings SET data=data-'projectId' WHERE data ? 'projectId';

DELETE FROM __SCHEMA__.resources WHERE kind='project';
