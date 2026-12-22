// Draws the Claude Tasks app icon: an orange starburst on a dark glass tile.
import AppKit

let size: CGFloat = 1024
let img = NSImage(size: NSSize(width: size, height: size))
img.lockFocus()
let ctx = NSGraphicsContext.current!.cgContext

// tile
let tile = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)
NSGradient(colors: [NSColor(calibratedRed: 0.17, green: 0.17, blue: 0.19, alpha: 1),
                    NSColor(calibratedRed: 0.08, green: 0.08, blue: 0.09, alpha: 1)])!
    .draw(in: tile, angle: -90)
NSColor(white: 1, alpha: 0.10).setStroke()
tile.lineWidth = 6
tile.stroke()

// warm glow behind the star
let glow = NSGradient(colors: [NSColor(calibratedRed: 0.95, green: 0.50, blue: 0.25, alpha: 0.35),
                               NSColor(calibratedRed: 0.95, green: 0.50, blue: 0.25, alpha: 0.0)])!
glow.draw(fromCenter: NSPoint(x: 512, y: 512), radius: 0, toCenter: NSPoint(x: 512, y: 512), radius: 330, options: [])

// starburst: 12 tapered rays of two lengths
ctx.saveGState()
ctx.translateBy(x: 512, y: 512)
let orange = NSColor(calibratedRed: 0.86, green: 0.47, blue: 0.34, alpha: 1)
orange.setFill()
for i in 0..<12 {
    let angle = CGFloat(i) * .pi / 6 + 0.13
    let len: CGFloat = i % 2 == 0 ? 300 : 245
    ctx.saveGState()
    ctx.rotate(by: angle)
    let ray = NSBezierPath()
    ray.move(to: NSPoint(x: -34, y: 0))
    ray.curve(to: NSPoint(x: 0, y: len), controlPoint1: NSPoint(x: -30, y: len * 0.55), controlPoint2: NSPoint(x: -12, y: len * 0.95))
    ray.curve(to: NSPoint(x: 34, y: 0), controlPoint1: NSPoint(x: 12, y: len * 0.95), controlPoint2: NSPoint(x: 30, y: len * 0.55))
    ray.close()
    ray.fill()
    ctx.restoreGState()
}
NSBezierPath(ovalIn: NSRect(x: -70, y: -70, width: 140, height: 140)).fill()
ctx.restoreGState()
img.unlockFocus()

let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
let png = rep.representation(using: .png, properties: [:])!
try! png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
