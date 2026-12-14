import Foundation

/// Two copies of the existing orb surface, joined by a tangent neck that pinches to zero.
enum WatchGooGeometry {
    static func paths(progress: Double, single: Double, split: Double, separation: Double,
                      seconds: Double, bands: SIMD3<Double>) -> [[CGPoint]] {
        let p = min(1, max(0, progress))
        let diameter = single + (split - single) * p
        let radius = diameter / 2
        let distance = separation * p
        let unit = YogurtOrbGeometry.points(seconds: seconds, bands: bands)
        func translated(_ x: Double) -> [CGPoint] {
            unit.map { CGPoint(x: ($0.x - 0.5) * diameter + x, y: ($0.y - 0.5) * diameter) }
        }
        let left = translated(-distance / 2)
        if p == 0 { return [left] }
        let right = translated(distance / 2)
        guard p < 0.94 else { return [left, right] }
        let fade = min(1, max(0, (p - 0.72) / 0.22))
        let tension = 0.5 * (1 - fade * fade * (3 - 2 * fade))
        let overlap = distance < diameter ? acos(distance / diameter) : 0
        let angle = overlap + (Double.pi / 2 - overlap) * tension
        func onSurface(_ points: [CGPoint], angle: Double) -> CGPoint {
            let turn = (angle / (2 * Double.pi) + 1).truncatingRemainder(dividingBy: 1)
            let index = turn * Double(points.count)
            let a = points[Int(index) % points.count]
            let b = points[(Int(index) + 1) % points.count]
            let t = index - floor(index)
            return CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
        }
        let upperLeft = onSurface(left, angle: -angle)
        let upperRight = onSurface(right, angle: Double.pi + angle)
        let lowerRight = onSurface(right, angle: Double.pi - angle)
        let lowerLeft = onSurface(left, angle: angle)
        // The bridge lives inside the overlap until its endpoints separate.
        guard upperRight.x > upperLeft.x else { return [left, right] }
        let handle = min(radius * 2.4 * tension, (upperRight.x - upperLeft.x) / 2,
                         min(abs(upperLeft.y), abs(upperRight.y)) * 0.8 / max(0.01, cos(angle)))
        func curve(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint, _ d: CGPoint) -> [CGPoint] {
            (0...16).map { step in
                let t = Double(step) / 16, u = 1 - t
                return CGPoint(x: u*u*u*a.x + 3*u*u*t*b.x + 3*u*t*t*c.x + t*t*t*d.x,
                               y: u*u*u*a.y + 3*u*u*t*b.y + 3*u*t*t*c.y + t*t*t*d.y)
            }
        }
        let dx = sin(angle) * handle, dy = cos(angle) * handle
        let upper = curve(upperLeft, CGPoint(x: upperLeft.x + dx, y: upperLeft.y + dy),
                          CGPoint(x: upperRight.x - dx, y: upperRight.y + dy), upperRight)
        let lower = curve(lowerRight, CGPoint(x: lowerRight.x - dx, y: lowerRight.y - dy),
                          CGPoint(x: lowerLeft.x + dx, y: lowerLeft.y - dy), lowerLeft)
        return [left, right, upper + lower]
    }
}
