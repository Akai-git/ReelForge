import type { FastifyInstance } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { synthesize, transcribe } from '../modules/ai/index.js'
import { storeBuffer, publicUrl, audioExtOf } from '../storage.js'

/**
 * 语音能力：TTS 与 ASR 都走用户自己配置的 OpenAI 兼容模型。
 * 没有配置模型时适配器会明确报错，不用伪造音频或台词。
 */
export async function audioRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/audio/tts', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const text = String(body.text || '').trim()
      if (!text) throw new ApiError(400, '请提供待合成的文本')
      const buffer = await synthesize({
        modelId: body.modelId ? String(body.modelId) : undefined,
        text,
        voice: body.voice ? String(body.voice) : undefined,
        cloneModelId: body.cloneModelId ? String(body.cloneModelId) : undefined,
      })
      const stored = storeBuffer('uploads', buffer, `tts.${audioExtOf(buffer, String(body.format || 'mp3'))}`)
      return ok({ url: publicUrl(stored.url), rel: stored.rel, size: stored.size })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/audio/asr', async (req, reply) => {
    try {
      // req.parts() 只在 multipart 下可用；JSON/空 body 会抛普通 Error 被归一成 500，
      // 这里显式判内容类型，给客户端可读的 415。
      const contentType = String(req.headers['content-type'] || '')
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        throw new ApiError(415, '请使用 multipart/form-data 上传音频文件')
      }
      const parts = req.parts()
      // 必须在循环内 toBuffer：先攒 part 再读会在 fastify multipart 上死锁
      let audio: Buffer | null = null
      let filename = ''
      let modelId = ''
      for await (const part of parts) {
        if (part.type === 'file' && !audio) {
          audio = await part.toBuffer()
          filename = part.filename
        } else if (part.type === 'field' && part.fieldname === 'modelId') {
          modelId = String(part.value ?? '')
        }
      }
      if (!audio) throw new ApiError(400, '没有收到音频文件')
      const text = await transcribe({
        modelId: modelId || undefined,
        audio,
        filename: filename || 'audio.mp3',
      })
      return ok({ text })
    } catch (error) { return sendError(reply, error) }
  })
}
