import type { AnyCircuitElement, PcbPlatedHole, PcbSmtPad } from "circuit-json"
import Debug from "debug"
import type { DsnPcb, PathShape } from "lib/dsn-pcb/types"
import { parsePadstackName } from "lib/utils/get-padstack-name"
import {
  isApproximatelyEqualAngle,
  isBackSide,
  isThruHolePadstack,
  normalizeRotationDeg,
  resolvePadstackLayerForSide,
  transformDsnLocalOffsetToBoardOffset,
} from "lib/utils/transform-dsn-placement"
import { applyToPoint } from "transformation-matrix"

const debug = Debug("dsn-converter:convertPadstacksToSmtpads")

function getPolygonPoints(
  coordinates: number[],
  center: { x: number; y: number },
  place: { side?: string; rotation?: number },
) {
  const points: Array<{ x: number; y: number }> = []

  for (let i = 0; i < coordinates.length; i += 2) {
    const offset = transformDsnLocalOffsetToBoardOffset(
      { x: coordinates[i], y: coordinates[i + 1] },
      place,
    )
    const point = {
      x: center.x + offset.x / 1000,
      y: center.y + offset.y / 1000,
    }

    const firstPoint = points[0]
    const isClosingPoint =
      firstPoint &&
      point.x === firstPoint.x &&
      point.y === firstPoint.y &&
      i === coordinates.length - 2

    if (!isClosingPoint) {
      points.push(point)
    }
  }

  if (isBackSide(place.side)) {
    points.reverse()
  }

  return points
}

function getRectangleDimensionsFromPolygon(coordinates: number[]) {
  const uniquePoints = new Map<string, { x: number; y: number }>()

  for (let i = 0; i < coordinates.length; i += 2) {
    const x = coordinates[i]
    const y = coordinates[i + 1]
    uniquePoints.set(`${x},${y}`, { x, y })
  }

  if (uniquePoints.size !== 4) return null

  const xs = [...new Set([...uniquePoints.values()].map((point) => point.x))]
  const ys = [...new Set([...uniquePoints.values()].map((point) => point.y))]

  if (xs.length !== 2 || ys.length !== 2) return null

  const corners = new Set(xs.flatMap((x) => ys.map((y) => `${x},${y}`)))

  if ([...uniquePoints.keys()].some((point) => !corners.has(point))) {
    return null
  }

  return {
    offset: { x: (xs[0] + xs[1]) / 2, y: (ys[0] + ys[1]) / 2 },
    width: Math.abs(xs[1] - xs[0]) / 1000,
    height: Math.abs(ys[1] - ys[0]) / 1000,
  }
}

function isApproximatelyEqual(a: number, b: number) {
  return Math.abs(a - b) < 1e-6
}

// A two-point path is a round-ended stroke. Transform its endpoints so a
// mirrored diagonal changes direction as well as moving its midpoint.
function getStraightPadGeometry(
  path: PathShape,
  pin: { x: number; y: number },
  place: { side?: string; rotation?: number },
) {
  const [x1, y1, x2, y2] = path.coordinates
  const a = transformDsnLocalOffsetToBoardOffset({ x: x1, y: y1 }, place)
  const b = transformDsnLocalOffsetToBoardOffset({ x: x2, y: y2 }, place)
  const dx = b.x - a.x
  const dy = b.y - a.y
  const stroke = path.width / 1000
  const center = {
    x: pin.x + (a.x + b.x) / 2000,
    y: pin.y + (a.y + b.y) / 2000,
  }
  const radius = stroke / 2
  const length = Math.hypot(dx, dy) / 1000
  if (length === 0) return { ...center, shape: "circle" as const, radius }

  if (isApproximatelyEqual(dx, 0) || isApproximatelyEqual(dy, 0)) {
    const horizontal = Math.abs(dx) > Math.abs(dy)
    return {
      ...center,
      shape: "pill" as const,
      radius,
      width: horizontal ? length + stroke : stroke,
      height: horizontal ? stroke : length + stroke,
    }
  }

  // A fully rounded rectangle also renders in viewers without rotated_pill.
  return {
    ...center,
    shape: "rotated_rect" as const,
    corner_radius: radius,
    width: length + stroke,
    height: stroke,
    ccw_rotation:
      normalizeRotationDeg((Math.atan2(dy, dx) * 180) / Math.PI) % 180,
  }
}

export function convertPadstacksToSmtPads(
  pcb: DsnPcb,
  dsnToCircuitJsonTransform: any,
): AnyCircuitElement[] {
  const elements: AnyCircuitElement[] = []
  const { padstacks, images } = pcb.library

  debug("processing padstacks...")
  images.forEach((image) => {
    const componentId = image.name
    const placementComponent = pcb.placement.components.find(
      (comp) => comp.name === componentId,
    )

    if (!placementComponent) {
      console.warn(`No placement component found for image: ${componentId}`)
      return
    }

    placementComponent.places.forEach((place) => {
      debug("processing place...", { place })
      const { x: compX, y: compY, side } = place
      const normalizedRotation = normalizeRotationDeg(place.rotation ?? 0)
      const isQuarterTurn =
        isApproximatelyEqualAngle(normalizedRotation, 90) ||
        isApproximatelyEqualAngle(normalizedRotation, 270)
      const isAxisAlignedRotation =
        isQuarterTurn ||
        isApproximatelyEqualAngle(normalizedRotation, 0) ||
        isApproximatelyEqualAngle(normalizedRotation, 180)

      image.pins.forEach((pin) => {
        const padstack = padstacks.find((p) => p.name === pin.padstack_name)
        debug("found padstack", { padstack })

        if (!padstack) {
          console.warn(`No padstack found for pin: ${pin.padstack_name}`)
          return
        }

        const rotatedPinOffset = transformDsnLocalOffsetToBoardOffset(
          { x: pin.x, y: pin.y },
          place,
        )

        const { x: circuitX, y: circuitY } = applyToPoint(
          dsnToCircuitJsonTransform,
          {
            x: (compX || 0) + rotatedPinOffset.x,
            y: (compY || 0) + rotatedPinOffset.y,
          },
        )

        const commonIds = {
          pcb_component_id: `${componentId}_${place.refdes}`,
          pcb_port_id: `pcb_port_${componentId}-Pad${pin.pin_number}_${place.refdes}`,
          port_hints: [pin.pin_number.toString()],
        }
        const pcbPlatedHoleId = `pcb_plated_hole_${componentId}_${place.refdes}_${pin.pin_number}`
        const parsedPadstackName = parsePadstackName(padstack.name)

        // ── Through-hole detection ──────────────────────────────────────────
        if (isThruHolePadstack(padstack)) {
          const circleShape = padstack.shapes.find(
            (s) => s.shapeType === "circle",
          )
          const pathShape = padstack.shapes.find((s) => s.shapeType === "path")

          if (circleShape && circleShape.shapeType === "circle") {
            const outerDiameter = circleShape.diameter / 1000

            // Prefer explicit hole from parser, then name convention, then 60% estimate
            const holeDiameter =
              padstack.hole?.diameter !== undefined
                ? padstack.hole.diameter / 1000
                : parsedPadstackName?.shape === "circle"
                  ? parsedPadstackName.holeDiameter
                  : outerDiameter * 0.6

            const platedHole: PcbPlatedHole = {
              type: "pcb_plated_hole",
              pcb_plated_hole_id: pcbPlatedHoleId,
              ...commonIds,
              shape: "circle",
              x: circuitX,
              y: circuitY,
              outer_diameter: outerDiameter,
              hole_diameter: holeDiameter,
              layers: ["top", "bottom"],
            }
            elements.push(platedHole)
            return
          }

          if (pathShape && pathShape.shapeType === "path") {
            const [x1, y1, x2, y2] = pathShape.coordinates
            const strokeWidth = pathShape.width / 1000
            const endpointDist =
              Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2) / 1000
            const isHorizontal = Math.abs(x2 - x1) >= Math.abs(y2 - y1)

            const major = endpointDist + strokeWidth
            const minor = strokeWidth
            const outerWidth = isHorizontal ? major : minor
            const outerHeight = isHorizontal ? minor : major

            let holeWidth: number
            let holeHeight: number
            if (padstack.hole?.width !== undefined) {
              holeWidth = padstack.hole.width / 1000
              holeHeight = (padstack.hole.height ?? padstack.hole.width) / 1000
            } else {
              const parsedNameMatchesOuterDimensions =
                parsedPadstackName?.shape === "oval" &&
                isApproximatelyEqual(parsedPadstackName.width, outerWidth) &&
                isApproximatelyEqual(parsedPadstackName.height, outerHeight)

              if (
                parsedPadstackName?.shape === "oval" &&
                !parsedNameMatchesOuterDimensions
              ) {
                holeWidth = parsedPadstackName.width
                holeHeight = parsedPadstackName.height
              } else {
                holeWidth = outerWidth * 0.6
                holeHeight = outerHeight * 0.6
              }
            }

            const platedHole: PcbPlatedHole = {
              type: "pcb_plated_hole",
              pcb_plated_hole_id: pcbPlatedHoleId,
              ...commonIds,
              shape: "oval",
              x: circuitX,
              y: circuitY,
              outer_width: isQuarterTurn ? outerHeight : outerWidth,
              outer_height: isQuarterTurn ? outerWidth : outerHeight,
              hole_width: isQuarterTurn ? holeHeight : holeWidth,
              hole_height: isQuarterTurn ? holeWidth : holeHeight,
              ccw_rotation: isAxisAlignedRotation ? 0 : normalizedRotation,
              layers: ["top", "bottom"],
            }
            elements.push(platedHole)
            return
          }
        }

        // ── SMT pad (single-layer or unrecognised padstack) ─────────────────
        const rectShape = padstack.shapes.find((s) => s.shapeType === "rect")
        const polygonShape = padstack.shapes.find(
          (s) => s.shapeType === "polygon",
        )
        const circleShape = padstack.shapes.find(
          (s) => s.shapeType === "circle",
        )
        const pathShape = padstack.shapes.find((s) => s.shapeType === "path")

        debug("found shapes", {
          rectShape,
          polygonShape,
          circleShape,
          pathShape,
        })

        const pcbSmtPadId = `pcb_smtpad_${componentId}_${place.refdes}_${Number(pin.pin_number) - 1}`
        const layer = resolvePadstackLayerForSide(padstack, side)
        let width: number
        let height: number
        let rectOffset = { x: 0, y: 0 }

        if (rectShape) {
          const [x1, y1, x2, y2] = rectShape.coordinates
          rectOffset = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 }
          width = Math.abs(x2 - x1) / 1000
          height = Math.abs(y2 - y1) / 1000
        } else if (polygonShape) {
          const coordinates = polygonShape.coordinates
          let minX = Infinity
          let maxX = -Infinity
          let minY = Infinity
          let maxY = -Infinity
          for (let i = 0; i < coordinates.length; i += 2) {
            const x = coordinates[i]
            const y = coordinates[i + 1]
            minX = Math.min(minX, x)
            maxX = Math.max(maxX, x)
            minY = Math.min(minY, y)
            maxY = Math.max(maxY, y)
          }
          width = Math.abs(maxX - minX) / 1000
          height = Math.abs(maxY - minY) / 1000
        } else if (pathShape) {
          if (pathShape.coordinates.length === 4) {
            elements.push({
              type: "pcb_smtpad",
              pcb_smtpad_id: pcbSmtPadId,
              ...commonIds,
              layer,
              ...getStraightPadGeometry(
                pathShape,
                { x: circuitX, y: circuitY },
                place,
              ),
            })
            return
          }

          const [x1, y1, x2, y2] = pathShape.coordinates
          width = pathShape.width / 1000
          height = Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2) / 1000
        } else if (circleShape) {
          const radius = circleShape.diameter / 2 / 1000
          width = radius
          height = radius
        } else {
          console.warn(`No valid shape found for padstack: ${padstack.name}`)
          return
        }

        let pcbPad: PcbSmtPad
        const rectangleDimensionsFromPolygon = polygonShape
          ? getRectangleDimensionsFromPolygon(polygonShape.coordinates)
          : null
        const shouldImportPolygonAsRect =
          !!polygonShape && !!rectangleDimensionsFromPolygon

        if (polygonShape && !shouldImportPolygonAsRect) {
          pcbPad = {
            type: "pcb_smtpad",
            pcb_smtpad_id: pcbSmtPadId,
            ...commonIds,
            shape: "polygon",
            points: getPolygonPoints(
              polygonShape.coordinates,
              {
                x: circuitX,
                y: circuitY,
              },
              place,
            ),
            layer,
          }
        } else if (rectShape || pathShape || shouldImportPolygonAsRect) {
          // DSN pad geometry is local to the pin. Offset copper can be
          // mirrored and rotated without moving the electrical port.
          const offset = transformDsnLocalOffsetToBoardOffset(
            rectangleDimensionsFromPolygon?.offset ?? rectOffset,
            place,
          )
          const center = {
            x: circuitX + offset.x / 1000,
            y: circuitY + offset.y / 1000,
          }
          const baseWidth = rectangleDimensionsFromPolygon?.width ?? width
          const baseHeight = rectangleDimensionsFromPolygon?.height ?? height

          if (isAxisAlignedRotation) {
            pcbPad = {
              type: "pcb_smtpad",
              pcb_smtpad_id: pcbSmtPadId,
              ...commonIds,
              shape: "rect",
              ...center,
              width: isQuarterTurn ? baseHeight : baseWidth,
              height: isQuarterTurn ? baseWidth : baseHeight,
              layer,
            }
          } else {
            pcbPad = {
              type: "pcb_smtpad",
              pcb_smtpad_id: pcbSmtPadId,
              ...commonIds,
              shape: "rotated_rect",
              ...center,
              width: baseWidth,
              height: baseHeight,
              ccw_rotation: normalizedRotation,
              layer,
            }
          }
        } else {
          pcbPad = {
            type: "pcb_smtpad",
            pcb_smtpad_id: pcbSmtPadId,
            ...commonIds,
            shape: "circle",
            x: circuitX,
            y: circuitY,
            radius: circleShape!.diameter / 2 / 1000,
            layer,
          }
        }

        elements.push(pcbPad)
      })
    })
  })
  return elements
}
