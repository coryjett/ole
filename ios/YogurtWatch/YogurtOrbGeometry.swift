import Foundation

/// Unit-space surface shared by native Record/Stop controls; bands are normalized low/mid/high energy.
enum YogurtOrbGeometry {
    static let cycle = 48.0
    static let pointCount = 64

    static func points(seconds: Double, bands: SIMD3<Double>) -> [CGPoint] {
        let phase = 2 * Double.pi * seconds.truncatingRemainder(dividingBy: cycle) / cycle
        let low = min(1, max(0, bands.x))
        let mid = min(1, max(0, bands.y))
        let high = min(1, max(0, bands.z))
        return (0..<pointCount).map { index in
            let angle = 2 * Double.pi * Double(index) / Double(pointCount)
            let fold = 0.5 + 0.25 * sin(3 * angle + phase) + 0.25 * cos(2 * angle - phase)
            let audio = (low * (1 + sin(2 * angle + phase))
                         + mid * (1 + cos(3 * angle - phase))
                         + high * (1 + sin(5 * angle + phase))) / 6
            // Cardinal points retain the full circle bounds; folds move inward, never beyond the hit target.
            let envelope = pow(sin(2 * angle), 2)
            let radius = 0.5 - envelope * (0.032 * fold + 0.012 * audio)
            return CGPoint(x: 0.5 + radius * cos(angle), y: 0.5 + radius * sin(angle))
        }
    }
}
