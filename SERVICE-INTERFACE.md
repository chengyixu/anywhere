# Current concrete service exports

Main owns src/application/service.ts and PostgresStore. This file records actual implemented signatures for integration, not a second DTO schema.

- PostgresStore(pool,{schema?:string}); migrate(pool,{schema?:string}) and hashToken(token) exported src/infrastructure/postgres/store.ts.
- bootstrapToken(store,principal,cleartextToken,label?) exported store.ts; store.bootstrapToken(principal,hash,label) is an explicit one-time internal method. Calling after any token exists throws BOOTSTRAP_COMPLETE. Server can catch that explicit code only; never silently replace the existing token.
- AnywhereService({store,archive?,embeddings?,agent?,version?}) from src/application/service.ts.
- authenticate(token): Principal|null, health(): Health.
- get/list/create/update/removeResource; updateResource(p,id,patch,revision).
- createBinding(p,input), listBindings(p).
- issueScopedToken(p,TokenInput): TokenResponse (random token returned once); revokeToken(p,id).
- syncArchive(p): ArchiveSyncResult, search(p,SearchQuery): SearchResult, fetchContext(p,id,neighbors?), catchup(p,projectId,consumer,limit?), ackCursor(p,consumer,projectId,through).
- createRun(p,RunInput): Run (not wrapped admission); listRuns(p,threadId?),getRun(p,id),cancelRun(p,id).
- tick(): boolean (one request processed or dispatched), recover(): number, indexPending(limit?): number.
- bindSocial(p,input), authorizeSocial(SocialRoute), admitSocial(SocialInput),pendingDeliveries(),finishDelivery(id,state,externalId?,error?).
- claimRuntime(p,sourceId),completeRuntime(p,sourceId,taskId,result).

AgentTools now has gatewaySessionId?:string, supplied by service.tick with a stored hosted source/native-session binding. Pi runner must set X-Magpie-Session from this field, not create a second unrelated session ID.

Main added durable channel state at src/infrastructure/channel-state/index.ts. Exports PostgresChannelState(pool,{schema?}) and PostgresChannelSecrets(pool,{schema?,key:Buffer,environment?:ProcessEnv}). They implement current src/channels/types.ts by delegation; no bot activity is started automatically. Server social supervisor wiring follows after channels stabilize.
