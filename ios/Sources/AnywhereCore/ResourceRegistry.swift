import Foundation
import Observation

public enum ResourceSelection {
    public static func runtimeTargets(_ resources: [Resource], projectID: String, mode: String) -> [Resource] {
        let capability = mode == "attach" ? "terminal.attach" : "runtime.prompt"
        return resources.filter { target in
            guard target.enabled, let nativeTarget = target.config["nativeTargetId"]?.stringValue, !nativeTarget.isEmpty else { return false }
            if target.kind == "source" {
                return target.config["projectId"]?.stringValue == projectID && target.capabilities.contains(capability)
            }
            guard target.kind == "workspace", target.parentId == projectID,
                  let sourceID = target.config["sourceId"]?.stringValue,
                  let source = resources.first(where: { $0.id == sourceID && $0.kind == "source" && $0.enabled }) else { return false }
            return source.capabilities.contains(capability)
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
    public func reload() async {
        isLoading = true
        defer { isLoading = false }
        do { resources = try await api.resources(); error = nil }
        catch { self.error = error.localizedDescription }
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
        do { _ = try await api.bindSocial(input); await reload(); return true }
        catch { self.error = error.localizedDescription; return false }
    }
}
