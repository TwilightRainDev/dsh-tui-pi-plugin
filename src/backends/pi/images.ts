/**
 * Images on the way into a PI prompt.
 *
 * PI takes base64 image blocks next to the text (`prompt.images`), and passes
 * them to whichever provider answers; the size and type limits that actually
 * bite belong to that provider, not to PI. The limits below are this backend's
 * own guard against handing over something absurd, not a claim about PI: they
 * mirror what the TUI lets a composer stage, and a refusal here reads as our
 * sentence, not as PI's.
 */
import type { ImageLimitsView } from '../../agent/capabilities.js'
import type { ImageRef } from '../../agent/events.js'
import { piText } from './text.js'

export const PI_IMAGE_LIMITS: ImageLimitsView = Object.freeze({
  mediaTypes: Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  maxImageBytes: 10 * 1024 * 1024,
  maxImagesPerMessage: 10,
  maxMessageImageBytes: 40 * 1024 * 1024,
  maxImageDimension: 8000,
  maxImagePixels: 40_000_000,
})

/** One base64 image block as PI's prompt command takes it. */
export interface PiImagePayload {
  readonly type: 'image'
  readonly data: string
  readonly mimeType: string
}

/** Read the staged images back into base64 blocks. A staged image whose bytes
 *  cannot be read anymore refuses the message instead of sending the text with
 *  part of it missing. */
export async function piImagePayloads(images: readonly ImageRef[]): Promise<readonly PiImagePayload[]> {
  if (images.length > PI_IMAGE_LIMITS.maxImagesPerMessage) {
    throw new Error(piText('pi-image-too-many', { max: PI_IMAGE_LIMITS.maxImagesPerMessage }))
  }
  const payloads: PiImagePayload[] = []
  let total = 0
  for (const image of images) {
    // Type and declared size first: reading a 30 MB screenshot only to refuse
    // it wastes the read and the base64 copy that follows.
    const mimeType = image.mediaType
    if (mimeType === undefined || !(PI_IMAGE_LIMITS.mediaTypes as readonly string[]).includes(mimeType)) {
      throw new Error(piText('pi-image-type', { type: mimeType ?? piText('doctor-unknown') }))
    }
    if (image.bytes !== undefined && image.bytes > PI_IMAGE_LIMITS.maxImageBytes) {
      throw new Error(piText('pi-image-too-large', { bytes: image.bytes, max: PI_IMAGE_LIMITS.maxImageBytes }))
    }
    let bytes: Uint8Array
    try {
      bytes = await image.read()
    } catch (error) {
      throw new Error(piText('pi-image-unreadable', { name: image.name ?? image.id, err: error instanceof Error ? error.message : String(error) }))
    }
    if (bytes.byteLength > PI_IMAGE_LIMITS.maxImageBytes) {
      throw new Error(piText('pi-image-too-large', { bytes: bytes.byteLength, max: PI_IMAGE_LIMITS.maxImageBytes }))
    }
    total += bytes.byteLength
    if (total > PI_IMAGE_LIMITS.maxMessageImageBytes) {
      throw new Error(piText('pi-image-total-too-large', { bytes: total, max: PI_IMAGE_LIMITS.maxMessageImageBytes }))
    }
    payloads.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType })
  }
  return payloads
}
