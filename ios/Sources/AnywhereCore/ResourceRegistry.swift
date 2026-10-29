import Foundation
import Observation

public enum ResourceSelection {
    public static func isEffectivelyEnabled(_ resource: Resource, in resources: [Resource]) -> Bool {
        var current = resource
        var visited = Set<String>()
        while true {
            guard current.enabled, visited.insert(current.id).inserted else { return false }
            guard let parentID = current.parentId else { return true }
            guard let parent = resources.first(where: { $0.id == parentID && $0.ownerId == resource.ownerId }) else { return false }
            current = parent
        }
    }
    public static func bindingSources(_ resources: [Resource], principal: Principal) -> [Resource] {
        resources.filter { source in
            guard source.kind == "source", source.ownerId == principal.ownerId,
                  principal.admin || source.id == principal.subjectId else { return false }
            var current = source
            var visited = Set<String>()
            while true {
                guard current.enabled, visited.insert(current.id).inserted else { return false }
                guard let parentID = current.parentId else { return true }
                guard let parent = resources.first(where: { $0.id == parentID && $0.ownerId == source.ownerId }) else {
                    // Scoped source credentials cannot always read their device ancestor.
                    // The core remains responsible for enforcing its effective state at binding time.
                    return !principal.admin && source.id == principal.subjectId
                }
                current = parent
            }
        }
    }
    public static func runtimeTargets(_ resources: [Resource], projectID: String, mode: String) -> [Resource] {
        let project = resources.first(where: { $0.id == projectID })
        if let project, project.kind != "project" || !isEffectivelyEnabled(project, in: resources) { return [] }
        let capability = mode == "attach" ? "terminal.attach" : "runtime.prompt"
        return resources.filter { target in
            guard project == nil || target.ownerId == project?.ownerId,
                  isEffectivelyEnabled(target, in: resources), let nativeTarget = target.config["nativeTargetId"]?.stringValue, !nativeTarget.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            if target.kind == "source" {
                if let parent = resources.first(where: { $0.id == target.parentId }), parent.kind == "project", parent.id != projectID { return false }
                return target.config["projectId"]?.stringValue == projectID && target.capabilities.contains(capability)
            }
            guard target.kind == "workspace", target.parentId == projectID,
                  target.capabilities.isEmpty || target.capabilities.contains(capability),
                  let sourceID = target.config["sourceId"]?.stringValue,
                  let source = resources.first(where: { $0.id == sourceID && $0.ownerId == target.ownerId && $0.kind == "source" }),
                  source.config["projectId"] == nil || source.config["projectId"]?.stringValue == projectID else { return false }
            if let parent = resources.first(where: { $0.id == source.parentId }), parent.kind == "project", parent.id != projectID { return false }
            return isEffectivelyEnabled(source, in: resources) && source.capabilities.contains(capability)
        }
    }
}

public enum SocialExecutionConfiguration {
    public static func execution(in configuration: [String: JSONValue]) throws -> SocialExecution {
        guard let value = configuration["execution"] else { return SocialExecution(mode: "discuss") }
        guard var fields = value.objectValue, Set(fields.keys).isSubset(of: ["mode", "targetId"]) else { throw SocialExecutionError.invalid }
        if let target = fields["targetId"], target.stringValue == nil { throw SocialExecutionError.invalid }
        if fields["mode"] == nil { fields["mode"] = .string("discuss") }
        return try JSONDecoder().decode(SocialExecution.self, from: JSONEncoder().encode(JSONValue.object(fields)))
    }
    public static func validated(_ execution: SocialExecution?, projectID: String, resources: [Resource]) throws -> SocialExecution {
        let execution = execution ?? SocialExecution(mode: "discuss")
        try validateShape(execution)
        if execution.mode == "work", let targetID = execution.targetId, !ResourceSelection.runtimeTargets(resources, projectID: projectID, mode: "work").contains(where: { $0.id == targetID }) {
            throw SocialExecutionError.unavailable
        }
        return execution
    }
    public static func setting(_ execution: SocialExecution, in configuration: [String: JSONValue]) throws -> [String: JSONValue] {
        var configuration = configuration
        configuration["execution"] = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(execution))
        return configuration
    }
    private static func validateShape(_ execution: SocialExecution) throws {
        guard execution.mode == "discuss" ? execution.targetId == nil : execution.mode == "work" && (execution.targetId == nil || !(execution.targetId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)) else {
            throw SocialExecutionError.invalid
        }
    }
}

private enum SocialExecutionError: Error, LocalizedError {
    case invalid, unavailable
    var errorDescription: String? {
        switch self {
        case .invalid: "Choose Discuss without a target, or Work with hosted Pi or an optional native target."
        case .unavailable: "Choose an enabled runtime target with runtime.prompt in this project."
        }
    }
}

@MainActor @Observable public final class ResourceRegistry {
    public private(set) var resources: [Resource] = []
    public private(set) var bindings: [SessionBinding] = []
    public private(set) var error: String?
    public private(set) var isLoading = false
    public private(set) var isSaving = false
    public let api: AnywhereAPI
    public init(api: AnywhereAPI) { self.api = api }
    public var projects: [Resource] { resources.filter { $0.kind == "project" } }
    public func threads(projectID: String) -> [Resource] { resources.filter { $0.kind == "thread" && $0.parentId == projectID } }
    @discardableResult public func reload() async -> Bool {
        isLoading = true
        defer { isLoading = false }
        do { resources = try await api.resources(); error = nil; return true }
        catch { self.error = error.localizedDescription; return false }
    }
    @discardableResult public func setEnabled(_ resource: Resource, enabled: Bool) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        do {
            _ = try await api.updateResource(id: resource.id, patch: ResourcePatch(enabled: enabled), revision: resource.revision)
            return await reload()
        } catch { self.error = error.localizedDescription; return false }
    }
    public func reloadBindings() async {
        do { bindings = try await api.bindings(); error = nil }
        catch { self.error = error.localizedDescription }
    }
    @discardableResult public func save(existing: Resource?, input: ResourceInput) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        do {
            var input = input
            if existing?.kind == "social", existing?.config["connectionId"] != nil {
                let execution = try SocialExecutionConfiguration.validated(SocialExecutionConfiguration.execution(in: input.config), projectID: input.parentId ?? "", resources: resources)
                input.config = try SocialExecutionConfiguration.setting(execution, in: input.config)
            }
            if let existing {
                _ = try await api.updateResource(id: existing.id, patch: ResourcePatch(name: input.name, parentId: input.parentId, enabled: input.enabled, config: input.config, capabilities: input.capabilities), revision: existing.revision)
            } else { _ = try await api.createResource(input) }
            await reload()
            return true
        } catch { self.error = error.localizedDescription; return false }
    }
    @discardableResult public func remove(_ resource: Resource) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        do { try await api.deleteResource(id: resource.id); await reload(); return true }
        catch { self.error = error.localizedDescription; return false }
    }
    @discardableResult public func bindSession(_ input: SessionBindingInput) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        do { _ = try await api.createBinding(input); await reloadBindings(); return true }
        catch { self.error = error.localizedDescription; return false }
    }
    @discardableResult public func bindSocial(_ input: SocialBindingInput) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        do {
            var input = input
            input.execution = try SocialExecutionConfiguration.validated(input.execution, projectID: input.projectId, resources: resources)
            _ = try await api.bindSocial(input); await reload(); return true
        } catch { self.error = error.localizedDescription; return false }
    }
}

/// Pairing URLs and login sessions live only for the visible management screen.
@MainActor @Observable public final class SocialConnectionControl {
    public private(set) var status: SocialStatus?
    public private(set) var login: WeChatLogin?
    public private(set) var error: String?
    public private(set) var isBusy = false
    private let registry: ResourceRegistry
    private let initialResource: Resource
    private let principal: Principal
    private var refreshedRevision: Int?
    private var generation = 0
    public init(registry: ResourceRegistry, resource: Resource, principal: Principal) {
        self.registry = registry; initialResource = resource; self.principal = principal
    }
    public var resource: Resource { registry.resources.first(where: { $0.id == initialResource.id }) ?? initialResource }
    public var canManage: Bool {
        principal.admin && principal.ownerId == resource.ownerId && resource.kind == "social" && resource.config["connectionId"] == nil
    }
    public var canPoll: Bool {
        guard let login else { return false }
        return !["confirmed", "expired", "verify_code_blocked", "binded_redirect"].contains(login.status)
    }
    public var canEnable: Bool {
        canManage && !isBusy && login?.status == "confirmed" && refreshedRevision == resource.revision && !resource.enabled
    }
    public func checkStatus() async { await perform(.status) }
    public func reconnect() async { guard resource.enabled else { return }; await perform(.reconnect) }
    public func begin() async {
        guard resource.config["platform"]?.stringValue == "wechat" else { return }
        await perform(.begin)
    }
    public func poll(verifyCode: String = "") async {
        guard canPoll else { return }
        await perform(.poll, verifyCode: verifyCode)
    }
    public func enable() async {
        guard canEnable else { return }
        isBusy = true; error = nil
        let current = generation
        let success = await registry.setEnabled(resource, enabled: true)
        guard current == generation else { return }
        isBusy = false
        if !success { error = registry.error; refreshedRevision = nil }
    }
    public func refreshAfterConfirmation() async {
        guard canManage, !isBusy, login?.status == "confirmed" else { return }
        isBusy = true
        let current = generation
        await refreshConfirmation(generation: current)
        if current == generation { isBusy = false }
    }
    public func clearTransient() {
        generation += 1
        login = nil; status = nil; error = nil; refreshedRevision = nil; isBusy = false
    }
    private enum Action { case status, reconnect, begin, poll }
    private func perform(_ action: Action, verifyCode: String = "") async {
        guard canManage, !isBusy else { return }
        isBusy = true; error = nil
        let current = generation
        defer { if current == generation { isBusy = false } }
        do {
            switch action {
            case .status, .reconnect:
                let result = action == .status ? try await registry.api.socialStatus(id: resource.id) : try await registry.api.reconnectSocial(id: resource.id)
                guard current == generation else { return }
                guard result.connectionId == resource.id else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
                status = result
            case .begin, .poll:
                let result: WeChatLogin
                if action == .begin {
                    login = nil; refreshedRevision = nil
                    result = try await registry.api.beginWeChat(id: resource.id)
                } else {
                    guard let login else { return }
                    let code = verifyCode.trimmingCharacters(in: .whitespacesAndNewlines)
                    result = try await registry.api.pollWeChat(id: resource.id, input: WeChatPoll(loginId: login.loginId, verifyCode: code.isEmpty ? nil : code))
                    guard result.loginId == login.loginId else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
                }
                guard current == generation else { return }
                var safe = result
                if action == .poll, safe.qrcodeUrl == nil { safe.qrcodeUrl = login?.qrcodeUrl }
                if ["confirmed", "expired", "verify_code_blocked", "binded_redirect"].contains(safe.status) { safe.qrcodeUrl = nil }
                login = safe
                if safe.status == "confirmed" { await refreshConfirmation(generation: current) }
            }
        } catch { if current == generation { self.error = error.localizedDescription } }
    }
    private func refreshConfirmation(generation current: Int) async {
        refreshedRevision = nil
        let refreshed = await registry.reload()
        guard current == generation else { return }
        if refreshed, let fresh = registry.resources.first(where: { $0.id == initialResource.id && $0.ownerId == principal.ownerId }) {
            refreshedRevision = fresh.revision; error = nil
        } else { error = registry.error ?? "The paired connection is unavailable. Refresh before enabling it." }
    }
}

/// Issued tokens are never persisted or copied to the clipboard automatically.
@MainActor @Observable public final class AccessTokenControl {
    public private(set) var issued: TokenResponse?
    public private(set) var error: String?
    public private(set) var notice: String?
    public private(set) var isBusy = false
    public let canManage: Bool
    private let api: AnywhereAPI
    private var generation = 0
    public init(api: AnywhereAPI, principal: Principal) { self.api = api; canManage = principal.admin }
    public func issue(_ input: TokenInput) async {
        guard canManage, !isBusy else { return }
        isBusy = true; issued = nil; error = nil; notice = nil
        let current = generation
        defer { if current == generation { isBusy = false } }
        do {
            let result = try await api.issueToken(input)
            guard current == generation else { return }
            issued = result
        } catch { if current == generation { self.error = error.localizedDescription } }
    }
    public func revoke(id: String) async {
        let id = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canManage, !isBusy, !id.isEmpty else { return }
        isBusy = true; error = nil; notice = nil
        let current = generation
        defer { if current == generation { isBusy = false } }
        do {
            try await api.revokeToken(id: id)
            guard current == generation else { return }
            if issued?.id == id { issued = nil }
            notice = "Token revoked."
        } catch { if current == generation { self.error = error.localizedDescription } }
    }
    public func dismissToken() { issued = nil }
    public func clearTransient() { generation += 1; issued = nil; error = nil; notice = nil; isBusy = false }
}
