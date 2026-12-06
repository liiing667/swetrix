import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator'

export class TransferProjectBodyDto {
  @Matches(/^(?!.*--)[a-zA-Z0-9-]{12}$/)
  readonly projectId: string

  @IsEmail()
  readonly email: string

  // Optional destination organisation. When omitted, the confirmation
  // transaction chooses the transferee's unique managed organisation or the
  // personal workspace.
  @IsOptional()
  @IsString()
  @MaxLength(36)
  readonly organisationId?: string | null
}
