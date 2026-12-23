import { z } from 'zod'

export const DriveDownloadToolSchema = z.object({
  data: z.object({ downloaded_file_content: z.object({ s3url: z.url({ protocol: /^https$/ }) }).optional() }),
  error: z.string().nullish(),
})
