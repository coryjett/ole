// swift-tools-version: 6.2
import PackageDescription
let package = Package(name: "WatchTransfer", platforms: [.watchOS(.v26), .iOS(.v26), .macOS(.v15)],
    products: [.library(name: "WatchTransfer", targets: ["WatchTransfer"])],
    targets: [.target(name: "WatchTransfer"), .testTarget(name: "WatchTransferTests", dependencies: ["WatchTransfer"])])
