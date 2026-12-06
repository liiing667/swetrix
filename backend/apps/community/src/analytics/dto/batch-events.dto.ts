import { ApiProperty } from '@nestjs/swagger'
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  Matches,
} from 'class-validator'

import { PID_REGEX } from '../../common/constants'
import { BATCH_ID_REGEX, MAX_EVENTS_PER_BATCH } from '../utils/batch-ingest'

export class BatchEventsDto {
  @ApiProperty({
    example: 'aUn1quEid-3',
    required: true,
    description:
      'The project ID. Every event in the batch is attributed to this project.',
  })
  @IsNotEmpty()
  @Matches(PID_REGEX, { message: 'The provided Project ID (pid) is incorrect' })
  pid: string

  @ApiProperty({
    example: 'mobile-sync-2026-12-07-0001',
    required: true,
    description:
      'Client-generated batch identity. Retrying a batch with the same batchId returns the stored per-event result instead of counting the events again.',
  })
  @IsNotEmpty()
  @Matches(BATCH_ID_REGEX, {
    message:
      'batchId must contain 1-128 letters, numbers, periods, underscores, colons or hyphens',
  })
  batchId: string

  @ApiProperty({
    required: true,
    description:
      'The events of the batch. Each event accepts the same fields as the single-event endpoint (without pid). Events are validated individually: accepted events are stored and failed ones are reported back with a diagnosable error.',
    type: 'array',
    items: { type: 'object' },
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_EVENTS_PER_BATCH)
  events: Record<string, any>[]
}
