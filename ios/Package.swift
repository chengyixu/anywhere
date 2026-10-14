// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AnywhereCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "AnywhereCore", targets: ["AnywhereCore"])],
    targets: [
        .target(name: "AnywhereCore"),
        .testTarget(name: "AnywhereCoreTests", dependencies: ["AnywhereCore"], resources: [.copy("Fixtures")])
    ]
)
