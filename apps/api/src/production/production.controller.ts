import { Body, Controller, Get, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { AuthUser } from '../common/auth-user';
import { CurrentUser, Roles } from '../common/decorators';
import { sendFile } from '../common/send-file';
import { OutputService } from './output.service';
import { ProductionService } from './production.service';

class CreateSheetDto {
  @IsString()
  date: string;
}

class IssueDto {
  @IsString() date: string;
  @IsString() productId: string;
  @IsString() @MaxLength(300) note: string;
  @IsOptional() @IsNumber() @Min(0) canMake?: number;
}

class ResolveIssueDto {
  @IsString() @MaxLength(300) resolution: string;
}

class SetOutputDto {
  @IsString() date: string;
  @IsString() productId: string;
  @IsNumber() @Min(0) qty: number;
}

/** Сводные накладные для цеха. */
@Controller('production')
@Roles('ADMIN', 'MANAGER', 'WORKSHOP', 'ACCOUNTANT')
export class ProductionController {
  constructor(
    private readonly production: ProductionService,
    private readonly output: OutputService,
  ) {}

  /** Выпуск на дату: по каждому товару — выпуск, резерв партнёров, остаток. */
  @Get('output')
  outputList(@Query('date') date: string) {
    return this.output.list(date);
  }

  /** Цех вносит (или правит) выпуск товара на дату. Склад ведут также бухгалтер и админ. */
  @Put('output')
  @Roles('ADMIN', 'WORKSHOP', 'ACCOUNTANT')
  setOutput(@CurrentUser() user: AuthUser, @Body() dto: SetOutputDto) {
    return this.output.set(user, dto.date, dto.productId, dto.qty);
  }

  /** «Провести выпуск» — документ «Выпуск продукции» в 1С. */
  @Post('output/post')
  @Roles('ADMIN', 'WORKSHOP', 'ACCOUNTANT')
  postOutput(@CurrentUser() user: AuthUser, @Body() dto: CreateSheetDto) {
    return this.output.post(user, dto.date);
  }

  @Get('summary')
  summary(@Query('date') date: string) {
    return this.production.summary(date);
  }

  @Post('sheets')
  @Roles('ADMIN', 'MANAGER', 'WORKSHOP')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateSheetDto) {
    return this.production.createSheet(user, dto.date);
  }

  /** Нехватка ингредиентов на дату и затронутые заказы. */
  @Get('issues')
  issues(@Query('date') date: string) {
    return this.production.issues(date);
  }

  /** Цех сообщает: «не хватает ингредиента» на товар. */
  @Post('issues')
  @Roles('ADMIN', 'MANAGER', 'WORKSHOP')
  reportIssue(@CurrentUser() user: AuthUser, @Body() dto: IssueDto) {
    return this.production.reportIssue(user, dto);
  }

  /** Менеджер закрывает вопрос. */
  @Post('issues/:id/resolve')
  @Roles('ADMIN', 'MANAGER')
  resolveIssue(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ResolveIssueDto) {
    return this.production.resolveIssue(user, id, dto.resolution);
  }

  @Get('sheets')
  sheets(@Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string) {
    return this.production.sheets(dateFrom, dateTo);
  }

  @Get('sheets/:id')
  sheet(@Param('id') id: string) {
    return this.production.sheet(id);
  }

  @Get('sheets/:id/xlsx')
  async sheetXlsx(@Param('id') id: string, @Res() res: Response) {
    sendFile(res, await this.production.sheetXlsx(id));
  }
}

/** Накладные на отгрузку по контрагентам. */
@Controller('invoices')
@Roles('ADMIN', 'MANAGER', 'ACCOUNTANT', 'COURIER')
export class InvoicesController {
  constructor(private readonly production: ProductionService) {}

  @Get()
  list(@Query('date') date: string) {
    return this.production.invoices(date);
  }

  @Get('xlsx')
  async xlsx(@Query('date') date: string, @Res() res: Response) {
    sendFile(res, await this.production.invoicesXlsx(date));
  }
}
