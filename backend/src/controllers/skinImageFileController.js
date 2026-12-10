'use strict'

/**
 * Authenticated proxy for admin viewing of lead skin photos.
 *
 * Telegram download links embed the bot token and expire, so they are never
 * stored for display or returned to the browser. Instead, each request:
 *   1. looks up the LeadSkinImage row by BOTH imageId and leadId (cross-lead
 *      access returns 404),
 *   2. calls Telegram getFile fresh with the stored telegramFileId,
 *   3. downloads the bytes server-side and streams them to the admin.
 *
 * Route-level auth (requireAuth) is applied in routes/leads.js.
 * Nothing here logs tokens, URLs, or image bytes.
 */

const prisma = require('../lib/prisma')

// Telegram Bot API cap for bot downloads (getFile docs: up to 20MB).
const MAX_TELEGRAM_FILE_BYTES = 20 * 1024 * 1024

class SkinImageError extends Error {
  constructor(status, publicMessage, internalCode) {
    super(internalCode || publicMessage)
    this.status = status
    this.publicMessage = publicMessage
  }
}

/**
 * Determines the image MIME type from the file's magic bytes.
 * Returns null for anything unrecognised: the file is then refused rather
 * than being labelled with a guessed type.
 */
function sniffImageMime(buf) {
  if (!buf || buf.length < 12) return null

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png'

  // GIF: "GIF87a" or "GIF89a"
  const head6 = buf.subarray(0, 6).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'

  // WEBP: "RIFF" .... "WEBP"
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }

  return null
}

/**
 * Cancels an unread upstream body so the connection is released. Never throws.
 */
async function cancelBody(res) {
  try {
    if (res.body) await res.body.cancel()
  } catch {
    // already closed or errored — nothing to release
  }
}

/**
 * Reads a fetch Response body into a Buffer without ever holding more than
 * `limit` bytes. The byte count is authoritative: the upstream stream is
 * cancelled as soon as the limit would be exceeded, so an absent or
 * understated Content-Length cannot bypass the cap. A Content-Length above
 * the limit is rejected before any body is read (fast path only).
 */
async function readBodyCapped(res, limit) {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await cancelBody(res)
    throw new SkinImageError(413, 'Photo is too large to display', 'download_declared_too_large')
  }

  if (!res.body) return Buffer.alloc(0)

  const reader = res.body.getReader()
  const chunks = []
  let total = 0

  for (;;) {
    let step
    try {
      step = await reader.read()
    } catch {
      throw new SkinImageError(502, 'Could not download the photo from Telegram', 'download_stream_error')
    }
    if (step.done) break

    total += step.value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new SkinImageError(413, 'Photo is too large to display', 'download_too_large')
    }
    chunks.push(Buffer.from(step.value))
  }

  return Buffer.concat(chunks, total)
}

/**
 * Fetches a fresh download of a Telegram file. Throws SkinImageError with a
 * public message on any failure. Error text never includes the token or URL.
 */
async function fetchTelegramImage(fileId, token) {
  let gfRes
  try {
    gfRes = await fetch(
      'https://api.telegram.org/bot' + token + '/getFile?file_id=' + encodeURIComponent(fileId)
    )
  } catch {
    throw new SkinImageError(502, 'Could not reach Telegram to retrieve the photo', 'getFile_network')
  }

  const gfData = await gfRes.json().catch(() => null)

  // Bad or revoked bot token is a configuration problem, not a missing photo.
  if (gfRes.status === 401 || gfRes.status === 403) {
    throw new SkinImageError(503, 'Photo retrieval is not configured', 'getFile_auth_' + gfRes.status)
  }
  if (gfRes.status >= 500 || gfRes.status === 429) {
    throw new SkinImageError(502, 'Telegram is temporarily unavailable', 'getFile_upstream_' + gfRes.status)
  }
  if (!gfData || !gfData.ok || !gfData.result || !gfData.result.file_path) {
    throw new SkinImageError(404, 'This photo is no longer available from Telegram', 'getFile_unavailable')
  }
  if (gfData.result.file_size && gfData.result.file_size > MAX_TELEGRAM_FILE_BYTES) {
    throw new SkinImageError(413, 'Photo is too large to display', 'file_too_large')
  }

  let dlRes
  try {
    dlRes = await fetch('https://api.telegram.org/file/bot' + token + '/' + gfData.result.file_path)
  } catch {
    throw new SkinImageError(502, 'Could not download the photo from Telegram', 'download_network')
  }

  if (dlRes.status === 404) {
    await cancelBody(dlRes)
    throw new SkinImageError(404, 'This photo is no longer available from Telegram', 'download_404')
  }
  if (!dlRes.ok) {
    await cancelBody(dlRes)
    throw new SkinImageError(502, 'Could not download the photo from Telegram', 'download_status_' + dlRes.status)
  }

  const buffer = await readBodyCapped(dlRes, MAX_TELEGRAM_FILE_BYTES)
  if (buffer.length === 0) {
    throw new SkinImageError(502, 'Telegram returned an empty photo', 'download_empty')
  }

  const contentType = sniffImageMime(buffer)
  if (!contentType) {
    throw new SkinImageError(502, 'Telegram returned a file that is not a recognised image', 'unsupported_format')
  }

  return { buffer, contentType }
}

/**
 * GET /api/leads/:id/skin-images/:imageId/file
 */
async function getSkinImageFile(req, res) {
  const leadId = req.params.id
  const imageId = req.params.imageId

  try {
    // Scoped by leadId so an image from another lead is indistinguishable from a missing one.
    const image = await prisma.leadSkinImage.findFirst({
      where: { id: imageId, leadId },
      select: { telegramFileId: true },
    })

    if (!image || !image.telegramFileId) {
      return res.status(404).json({ success: false, message: 'Photo not found' })
    }

    const token = process.env.TELEGRAM_LEAD_BOT_TOKEN
    if (!token) {
      console.error('[SkinImageFile] TELEGRAM_LEAD_BOT_TOKEN not configured')
      return res.status(503).json({ success: false, message: 'Photo retrieval is not configured' })
    }

    const { buffer, contentType } = await fetchTelegramImage(image.telegramFileId, token)

    res.set({
      'Content-Type': contentType,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, no-store',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
      // Only the same origin may embed this as a no-cors resource (e.g. <img>).
      // The admin UI fetches it with a CORS-mode request, which CORP does not block.
      'Cross-Origin-Resource-Policy': 'same-origin',
      // Image response: no scripts, styles, or embedded frames; cannot be framed.
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    })
    return res.status(200).end(buffer)
  } catch (err) {
    if (err instanceof SkinImageError) {
      console.warn('[SkinImageFile] unavailable | imageId=' + imageId + ' reason=' + err.message + ' status=' + err.status)
      return res.status(err.status).json({ success: false, message: err.publicMessage })
    }
    console.error('[SkinImageFile] failed | imageId=' + imageId + ' error=' + (err && err.name ? err.name : 'unknown'))
    return res.status(500).json({ success: false, message: 'Failed to retrieve photo' })
  }
}

module.exports = {
  getSkinImageFile,
  // Exported for focused tests
  sniffImageMime,
  fetchTelegramImage,
  SkinImageError,
  MAX_TELEGRAM_FILE_BYTES,
}
