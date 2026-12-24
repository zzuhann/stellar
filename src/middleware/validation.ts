import { Request, Response, NextFunction } from 'express';
import { z, ZodSchema, ZodError } from 'zod';
import { isValidCalendarDate } from '../utils/calendarDate';
import { normalizeSocialHandles } from '../utils/socialHandle';
import { isActiveTagSlug } from '../services/venueTags';
import { getTaipeiDateString } from '../utils/taipeiDate';

// 錯誤碼定義
export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
} as const;

// 通用驗證中間件
export const validateRequest = (schema: {
  body?: ZodSchema;
  query?: ZodSchema;
  params?: ZodSchema;
}) => {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      // 依序驗證，遇到錯誤立即停止
      if (schema.params) {
        const parsedParams = schema.params.parse(req.params);
        Object.assign(req.params, parsedParams);
      }

      if (schema.query) {
        const parsedQuery = schema.query.parse(req.query);
        Object.assign(req.query, parsedQuery);
        // 保留一份型別完整（已 transform/coerce）的解析結果，
        // 讓 controller 可以直接消費 req.validatedQuery，
        // 不用再對 req.query（Express 的 ParsedQs 型別）逐欄位 `as` 轉型。
        req.validatedQuery = parsedQuery;
      }

      if (schema.body) {
        req.body = schema.body.parse(req.body);
      }

      next();
    } catch (error) {
      if (error instanceof ZodError) {
        // 只取第一個錯誤
        const firstError = error.issues[0];

        return res.status(400).json({
          error: firstError.message,
          code: ERROR_CODES.VALIDATION_ERROR,
          field: firstError.path.join('.'),
        });
      }

      return res.status(500).json({
        error: 'Server Internal Error',
        code: 'INTERNAL_ERROR',
      });
    }
  };
};

// Firestore 文件 id：this.collection.doc() 產生的自動 id 固定是 20 碼英數字，
// 這裡放寬到含 -_ 保留彈性，但排除 / 等會被誤判為 Firestore path 分隔符的字元，
// 避免帶 "/" 的畸形 id 一路穿過 schema 驗證，直到 Firestore 查詢時才炸成未預期的 500
const firestoreDocIdSchema = (label: string) =>
  z
    .string()
    .min(1, `${label} 不能為空`)
    .regex(/^[A-Za-z0-9_-]+$/, `${label} 格式錯誤`);

// Rejection reason: required for `reject` endpoints, conditionally required for `review`/batch.
// Order is max -> trim -> min so a 500-char reason plus trailing spaces fails the same way everywhere.
const REASON_REQUIRED_MESSAGE = '拒絕原因為必填';
const REASON_TOO_LONG_MESSAGE = '拒絕原因不能超過 500 個字元';
const requiredReasonSchema = z
  .string({ error: REASON_REQUIRED_MESSAGE })
  .max(500, REASON_TOO_LONG_MESSAGE)
  .trim()
  .min(1, REASON_REQUIRED_MESSAGE);
const optionalReasonSchema = z.string().max(500, REASON_TOO_LONG_MESSAGE).trim().optional();

const addReasonRequiredIssue = (ctx: z.RefinementCtx, path: Array<string | number>) =>
  ctx.addIssue({ code: 'custom', message: REASON_REQUIRED_MESSAGE, path });

// 匿名投稿者的選填通知信箱；空字串視為未填
const submitterEmailSchema = z.preprocess(
  val => (typeof val === 'string' ? val.trim() || undefined : val),
  z.string().email('信箱格式不正確').max(254, '信箱不能超過 254 個字').optional()
);

// Artist 相關的 schema
export const artistSchemas = {
  // Repeated ?search= arrives as an array and crashed the service's toLowerCase()
  listQuery: z.object({
    search: z.string().optional(),
  }),
  create: z.object({
    stageName: z.string().min(1, '藝名為必填欄位').max(100, '藝名長度不能超過100個字元').trim(),
    stageNameZh: z.string().max(100, '中文藝名長度不能超過100個字元').trim().optional(),
    groupNames: z
      .array(z.string().trim().min(1, '團名不能為空').max(50, '團名長度不能超過50個字元'))
      .max(5, '最多只能選擇5個團體')
      .optional(),
    realName: z.string().max(100, '本名長度不能超過100個字元').trim().optional(),
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, '生日格式錯誤')
      .refine(val => isValidCalendarDate(val), '生日日期不存在')
      .optional(),
    profileImage: z.string().url('請輸入正確的圖片連結格式').optional(),
    submitterEmail: submitterEmailSchema,
  }),

  update: z.object({
    stageName: z
      .string()
      .min(1, '藝名為必填欄位')
      .max(100, '藝名長度不能超過100個字元')
      .trim()
      .optional(),
    stageNameZh: z.string().max(100, '中文藝名長度不能超過100個字元').trim().optional(),
    groupNames: z
      .array(z.string().trim().min(1, '團名不能為空').max(50, '團名長度不能超過50個字元'))
      .max(5, '最多只能選擇5個團體')
      .optional(),
    realName: z.string().max(100, '本名長度不能超過100個字元').trim().optional(),
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, '生日格式錯誤')
      .refine(val => isValidCalendarDate(val), '生日日期不存在')
      .optional(),
    profileImage: z.string().url('藝人圖片網址格式錯誤').optional(),
  }),

  review: z
    .object({
      status: z.enum(['approved', 'rejected', 'exists']),
      reason: optionalReasonSchema,
      // Must be declared: z.object strips unknown keys and the controller reads adminUpdate
      adminUpdate: z
        .object({
          groupNames: z
            .array(z.string().trim().min(1, '團名不能為空').max(50, '團名長度不能超過50個字元'))
            .max(5, '最多只能選擇5個團體')
            .optional(),
        })
        .optional(),
    })
    .superRefine((data, ctx) => {
      if (data.status === 'rejected' && !data.reason) addReasonRequiredIssue(ctx, ['reason']);
    }),

  // A body-less request must still get the Chinese "required" error on `reason`
  reject: z.preprocess(body => body ?? {}, z.object({ reason: requiredReasonSchema })),

  batchReview: z
    .object({
      updates: z
        .array(
          z.object({
            artistId: firestoreDocIdSchema('artistId'),
            status: z.enum(['approved', 'rejected', 'exists']),
            reason: optionalReasonSchema,
            groupNames: z
              .array(z.string().trim().min(1, '團名不能為空').max(50, '團名長度不能超過50個字元'))
              .max(5, '最多只能選擇5個團體')
              .optional(),
          })
        )
        .min(1, 'updates 不能為空')
        .max(50, '一次最多更新 50 筆'),
    })
    // 同一批 updates 裡不能有重複的 artistId，否則 service 會依序套用矛盾的狀態、寄出矛盾通知
    .superRefine((data, ctx) => {
      const seen = new Set<string>();
      data.updates.forEach((update, index) => {
        if (seen.has(update.artistId)) {
          ctx.addIssue({
            code: 'custom',
            message: `updates 中 artistId 重複：${update.artistId}`,
            path: ['updates', index, 'artistId'],
          });
        }
        seen.add(update.artistId);
        if (update.status === 'rejected' && !update.reason) {
          addReasonRequiredIssue(ctx, ['updates', index, 'reason']);
        }
      });
    }),
};

// Venue 相關的 schema

const venueRegionEnum = z.preprocess(
  val => (typeof val === 'string' ? val.replace(/臺/g, '台') : val),
  z.enum(
    [
      '台北',
      '新北',
      '桃園',
      '台中',
      '台南',
      '高雄',
      '基隆',
      '新竹',
      '嘉義',
      '宜蘭',
      '苗栗',
      '彰化',
      '南投',
      '雲林',
      '屏東',
      '花蓮',
      '台東',
      '澎湖',
      '金門',
      '連江',
    ],
    { error: '請選擇有效的地區' }
  )
);

// GET /venues 的 limit：若帶必須為正整數字串；sort=random 時為必填（見下方 refine）
const VENUE_CONTACT_URL_MESSAGE = '請輸入完整網址（以 http:// 或 https:// 開頭）';
const httpUrlSchema = (typeError: string) =>
  z
    .string({ error: typeError })
    .url(VENUE_CONTACT_URL_MESSAGE)
    .max(500, '網址不能超過 500 個字')
    .refine(val => /^https?:\/\//i.test(val), VENUE_CONTACT_URL_MESSAGE);
const venueContactUrlSchema = httpUrlSchema('聯絡連結格式不正確');
// Unlike contactUrl, '' / blank / null clear the field (stored as null)
const clearableHttpUrlSchema = (typeError: string) =>
  z
    .preprocess(
      val => (typeof val === 'string' ? val.trim() || null : val),
      httpUrlSchema(typeError).nullable()
    )
    .optional();
const venueBookingFormUrlSchema = clearableHttpUrlSchema('預約表單網址格式不正確');

const venueCapacityRangeEnum = z.enum(['20以下', '20-40', '40-60', '60以上'], {
  error: '請選擇有效的容納人數範圍',
});
const venuePreferredContactEnum = z.enum(['instagram', 'threads', 'line', 'form', 'other'], {
  error: '請選擇有效的預約聯絡方式',
});
const venueSocialHandle = z
  .string({ error: '社群帳號格式不正確' })
  .max(500, '社群帳號不能超過 500 個字')
  .trim()
  .optional();
const venueHandleSchema = z
  .string({ error: '社群帳號格式不正確' })
  .max(500, '社群帳號不能超過 500 個字')
  .trim()
  .transform(normalizeSocialHandles)
  .optional();

// venue-tags: design-backend.md §2.2
const venueTagSchema = z
  .object({
    slug: z.string({ error: '標籤格式不正確' }).refine(isActiveTagSlug, '標籤不存在或已停用'),
    limited: z.boolean({ error: '限期格式不正確' }).optional(),
    until: z
      .string({ error: '限期日期格式不正確' })
      .refine(isValidCalendarDate, '限期日期格式不正確或日期不存在')
      .optional(),
  })
  // until may be in the past (admin backfilling history); frontend only warns
  .refine(tag => tag.until === undefined || tag.limited === true, {
    message: '有限期日期時必須標示限期',
    path: ['limited'],
  })
  // limited:false means "not limited" → drop it so storage has one representation
  .transform(({ slug, limited, until }) => ({
    slug,
    ...(limited ? { limited: true as const } : {}),
    ...(until !== undefined ? { until } : {}),
  }));

const venueTagFieldSchemas = {
  tags: z
    .array(venueTagSchema, { error: '標籤格式不正確' })
    .superRefine((tags, ctx) => {
      const seen = new Set<string>();
      tags.forEach((tag, index) => {
        if (seen.has(tag.slug)) {
          ctx.addIssue({ code: 'custom', message: `標籤重複：${tag.slug}`, path: [index, 'slug'] });
        }
        seen.add(tag.slug);
      });
    })
    .optional(),
  sourceLinks: z
    .array(z.string({ error: '連結格式不正確' }), { error: '連結格式不正確' })
    .transform(links => links.map(link => link.trim()).filter(link => link !== ''))
    .pipe(z.array(httpUrlSchema('原始說明連結格式不正確')).max(5, '最多只能新增 5 個原始說明連結'))
    .optional(),
  equipmentNote: z
    .string({ error: '設備說明格式不正確' })
    .trim()
    .max(1000, '設備說明不能超過 1000 個字')
    .optional(),
  infoUpdatedOn: z
    .string({ error: '資料更新日期格式不正確' })
    .refine(isValidCalendarDate, '資料更新日期格式不正確或日期不存在')
    .nullable()
    .optional(),
  calendarUrl: clearableHttpUrlSchema('行事曆連結格式不正確'),
};

// Transit stops (design-backend.md §10.2); fully blank rows are dropped before counting
const isBlankTransitRow = (row: unknown): boolean =>
  typeof row === 'object' &&
  row !== null &&
  !Array.isArray(row) &&
  ['type', 'station', 'walkMinutes'].every(key => {
    const value = (row as Record<string, unknown>)[key];
    return value === undefined || value === null || (typeof value === 'string' && !value.trim());
  });

const transitStopsSchema = z.preprocess(
  val => (Array.isArray(val) ? val.filter(row => !isBlankTransitRow(row)) : val),
  z
    .array(
      z.object(
        {
          type: z.enum(['mrt', 'light_rail', 'train', 'hsr', 'bus'], { error: '請選交通類型' }),
          station: z
            .string({ error: '請填站名' })
            .trim()
            .min(1, '請填站名')
            .max(100, '站名不能超過 100 個字'),
          // An emptied number input arrives as ''; same as not filled
          walkMinutes: z
            .preprocess(
              v => (v === '' ? null : v),
              z
                .number({ error: '步行分鐘數必須是數字' })
                .int('步行分鐘數必須是 0–999 的整數')
                .min(0, '步行分鐘數必須是 0–999 的整數')
                .max(999, '步行分鐘數必須是 0–999 的整數')
                .nullable()
                .optional()
            )
            .transform(v => v ?? null),
        },
        { error: '交通方式格式不正確' }
      ),
      { error: '交通方式格式不正確' }
    )
    .max(5, '最多只能新增 5 個交通方式')
);

// Store questionnaire (design-backend.md §3.2); option values are dictionary slugs
const isPlainObject = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

const withoutUndefined = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;

const choiceQuestionSchema = <T extends readonly [string, ...string[]]>(
  options: T,
  requiredMessage: string
) =>
  z
    .object(
      {
        options: z
          .array(z.enum(options, { error: '選項不正確' }), { error: '選項不正確' })
          .default([]),
        discussable: z.boolean({ error: '「想先聊聊」格式不正確' }).optional(),
      },
      { error: requiredMessage }
    )
    .refine(q => q.options.length > 0 || q.discussable === true, { message: requiredMessage })
    .transform(withoutUndefined);

const venueFeesSchema = z
  .preprocess(
    // Limit fields only mean something for a free venue; drop them otherwise, even if invalid.
    // An empty/null date is "no date", not an invalid one.
    raw => {
      if (!isPlainObject(raw)) return raw;
      const blankUntil =
        raw.freeVenueUntil === null ||
        (typeof raw.freeVenueUntil === 'string' && !raw.freeVenueUntil.trim());
      if (raw.venueFee !== 'free') {
        return { ...raw, freeVenueLimited: undefined, freeVenueUntil: undefined };
      }
      return blankUntil ? { ...raw, freeVenueUntil: undefined } : raw;
    },
    z.object(
      {
        venueFee: z.enum(['free', 'paid', 'depends'], { error: '場地費選項不正確' }).optional(),
        freeVenueLimited: z.boolean({ error: '限期格式不正確' }).optional(),
        freeVenueUntil: z
          .string({ error: '限期日期格式不正確' })
          .refine(isValidCalendarDate, '限期日期格式不正確或日期不存在')
          // Unlike admin writes, a store cannot submit an offer that already ended
          .refine(d => d >= getTaipeiDateString(new Date()), '限期日期不能早於今天')
          .optional(),
        guarantee: z.enum(['yes', 'no'], { error: '保底選項不正確' }).optional(),
        deposit: z.enum(['yes', 'no'], { error: '押金選項不正確' }).optional(),
        discussable: z.boolean({ error: '「想先聊聊」格式不正確' }).optional(),
      },
      { error: '費用格式不正確' }
    )
  )
  .transform(fees =>
    withoutUndefined({
      ...fees,
      // A date implies a limited offer
      freeVenueLimited: fees.freeVenueUntil ? true : fees.freeVenueLimited,
    })
  );

const venueConditionsSchema = z
  .preprocess(
    // B only applies when A includes can_decorate; otherwise drop it without validating.
    // null fees/equipment mean "not answered", so fees still hits the required rule below.
    raw => {
      if (!isPlainObject(raw)) return raw;
      const decorates =
        isPlainObject(raw.uses) &&
        Array.isArray(raw.uses.options) &&
        raw.uses.options.includes('can_decorate');
      return {
        ...raw,
        fees: decorates && raw.fees !== null ? raw.fees : undefined,
        equipment: raw.equipment === null ? undefined : raw.equipment,
      };
    },
    z.object(
      {
        uses: choiceQuestionSchema(
          ['goods_distribution', 'can_decorate', 'private_booking'],
          '請選擇主辦可以在這裡做什麼'
        ),
        fees: venueFeesSchema.optional(),
        services: choiceQuestionSchema(
          ['parcel_receiving', 'early_setup', 'custom_menu', 'beginner_friendly'],
          '請選擇可以提供的服務'
        ),
        spaceTypes: z.object(
          {
            options: z
              .array(
                z.enum(['cafe', 'exhibition_space', 'bar', 'multi_space', 'takeaway_shop'], {
                  error: '空間類型選項不正確',
                }),
                { error: '請選擇空間類型' }
              )
              .min(1, '請選擇空間類型'),
          },
          { error: '請選擇空間類型' }
        ),
        equipment: z
          .array(
            z.enum(['projector', 'sound_system', 'display_fixtures'], { error: '設備選項不正確' }),
            { error: '設備格式不正確' }
          )
          .optional(),
        note: z.preprocess(
          val => (typeof val === 'string' ? val.trim() || undefined : val),
          z
            .string({ error: '補充說明格式不正確' })
            .max(1000, '補充說明不能超過 1000 個字')
            .optional()
        ),
        sourceLinks: venueTagFieldSchemas.sourceLinks,
        calendarUrl: venueTagFieldSchemas.calendarUrl,
      },
      { error: '場地條件格式不正確' }
    )
  )
  .superRefine((answers, ctx) => {
    if (!answers.uses.options.includes('can_decorate')) return;
    const fees = answers.fees;
    if (!fees || !(fees.venueFee || fees.guarantee || fees.deposit || fees.discussable === true)) {
      ctx.addIssue({ code: 'custom', message: '請回答佈置、辦生咖的費用', path: ['fees'] });
    }
  })
  .transform(withoutUndefined);

const venueLimitQuerySchema = z
  .string()
  .regex(/^\d+$/, { error: 'limit must be a positive integer' })
  .transform(Number)
  .refine(n => Number.isSafeInteger(n) && n > 0, { error: 'limit must be a positive integer' })
  .optional();

// GET /venues 的 page：非正整數（含缺少、0、負數、非數字字串）不報錯，視為未帶，
// 交由 VenueService 沿用 AdminService.resolvePagination 的 fallback 邏輯處理為 1
const venuePageQuerySchema = z.preprocess(value => {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}, z.number().int().positive().optional());

// Express 將重複的 query key（?region=a&region=b）解析為陣列，單一 key 則為字串，
// 兩種型態都要能吃到既有的 venueRegionEnum（含「臺」→「台」正規化與合法地區檢查）
const venueRegionQuerySchema = z.union([venueRegionEnum, z.array(venueRegionEnum)]).optional();

// GET /venues 的 lat/lng（sort=distance 時使用）：不能直接用 z.coerce.number() 包，
// 因為 Number('') / Number('   ') 會得到 0 而不是 NaN，會讓空字串座標被誤判為合法的
// 「緯度/經度 0 度」。先用 z.string().trim().min(1) 擋掉空字串/純空白字串，再轉數字並做範圍檢查。
const venueLatQuerySchema = z
  .string()
  .trim()
  .min(1, { error: 'lat must not be empty' })
  .transform(Number)
  .pipe(z.number().min(-90).max(90))
  .optional();

const venueLngQuerySchema = z
  .string()
  .trim()
  .min(1, { error: 'lng must not be empty' })
  .transform(Number)
  .pipe(z.number().min(-180).max(180))
  .optional();

// Anonymous submissions must not write curated fields; z.object strips unknown keys
const venueCreateSubmissionSchema = z.object({
  name: z
    .string({ error: '請填寫場地名稱' })
    .min(1, '場地名稱不能為空')
    .max(200, '場地名稱不能超過 200 個字')
    .trim(),
  address: z
    .string({ error: '請填寫地址' })
    .min(1, '地址不能為空')
    .max(500, '地址不能超過 500 個字')
    .trim(),
  region: venueRegionEnum,
  lat: z.number({ error: '緯度必須是數字' }).optional(),
  lng: z.number({ error: '經度必須是數字' }).optional(),
  placeId: z
    .string({ error: 'Google 地點 ID 格式不正確' })
    .max(500, 'Google 地點 ID 不能超過 500 個字')
    .trim()
    .optional(),
  nearestMrt: z
    .string({ error: '最近捷運站格式不正確' })
    .max(100, '最近捷運站不能超過 100 個字')
    .trim()
    .optional(),
  mrtWalkMinutes: z
    .number({ error: '步行分鐘數必須是數字' })
    .int('步行分鐘數必須是 0 以上的整數')
    .min(0, '步行分鐘數必須是 0 以上的整數')
    .nullable()
    .optional(),
  capacityRange: venueCapacityRangeEnum,
  description: z
    .string({ error: '場地介紹格式不正確' })
    .max(3000, '場地介紹不能超過 3000 個字')
    .trim()
    .optional(),
  hostTags: z
    .array(
      z
        .string({ error: '場地標籤格式不正確' })
        .min(1, '場地標籤不能為空')
        .max(50, '每個場地標籤不能超過 50 個字'),
      { error: '場地標籤格式不正確' }
    )
    .max(5, '最多只能新增 5 個場地標籤')
    .optional(),
  preferredContact: venuePreferredContactEnum,
  contactUrl: venueContactUrlSchema.optional(),
  bookingFormUrl: venueBookingFormUrlSchema,
  // null = not sent (no key written), so all three schemas accept it
  transitStops: transitStopsSchema
    .nullable()
    .optional()
    .transform(v => v ?? undefined),
  coverPhoto: z.string({ error: '請上傳封面照片' }).url('封面照片網址格式不正確'),
  otherPhotos: z
    .array(z.string({ error: '照片網址格式不正確' }).url('照片網址格式不正確'), {
      error: '照片格式不正確',
    })
    .max(9, '最多只能上傳 9 張其他照片')
    .optional(),
  socialMedia: z
    .object(
      { threads: venueHandleSchema, instagram: venueHandleSchema, line: venueSocialHandle },
      { error: '請填寫社群帳號' }
    )
    .refine(data => Boolean(data.instagram?.trim() || data.threads?.trim()), {
      message: '至少需要填寫 Instagram 或 Threads',
    }),
  venueConditions: venueConditionsSchema.optional(),
});

export const venueSchemas = {
  // sort !== 'distance' 時先移除 lat/lng，讓非距離排序帶任何座標值（含空字串、非數字）
  // 都靜默忽略、不報錯，也不會出現在 validatedQuery 裡（controller 不需要再判斷）。
  getVenues: z.preprocess(
    raw => {
      if (!raw || typeof raw !== 'object' || (raw as { sort?: unknown }).sort === 'distance') {
        return raw;
      }
      return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).filter(
          ([key]) => key !== 'lat' && key !== 'lng'
        )
      );
    },
    z
      .object({
        region: venueRegionQuerySchema,
        capacityRange: z
          .enum(['20以下', '20-40', '40-60', '60以上'], {
            error: 'capacityRange must be one of: 20以下, 20-40, 40-60, 60以上',
          })
          .optional(),
        search: z
          .string()
          .optional()
          .transform(value => {
            const trimmed = value?.trim();
            return trimmed && trimmed.length > 0 ? trimmed : undefined;
          }),
        sort: z
          .enum(['composite', 'eventCount', 'name', 'newest', 'random', 'distance'], {
            error:
              'sort must be "composite", "eventCount", "name", "newest", "random", or "distance"',
          })
          .optional(),
        limit: venueLimitQuerySchema,
        page: venuePageQuerySchema,
        status: z
          .enum(['active', 'inactive', 'pending', 'rejected', 'all'], {
            error: 'status must be one of: active, inactive, pending, rejected, all',
          })
          .optional(),
        lat: venueLatQuerySchema,
        lng: venueLngQuerySchema,
      })
      .refine(data => data.sort !== 'random' || data.limit !== undefined, {
        error: 'limit is required when sort is "random"',
        path: ['limit'],
      })
      .refine(
        data => data.sort !== 'distance' || (data.lat !== undefined && data.lng !== undefined),
        {
          error: 'lat and lng are required when sort is "distance"',
          path: ['lat'],
        }
      )
  ),
  batchReview: z.object({
    updates: z
      .array(
        z.object({
          venueId: z.string().min(1, 'venueId 不能為空'),
          status: z.enum(['active', 'rejected']),
        })
      )
      .min(1, 'updates 不能為空')
      .max(50, '一次最多更新 50 筆'),
  }),
  batchStatus: z.object({
    updates: z
      .array(
        z.object({
          venueId: z.string().min(1, 'venueId 不能為空'),
          status: z.enum(['active', 'inactive']),
        })
      )
      .min(1, 'updates 不能為空')
      .max(50, '一次最多更新 50 筆'),
  }),
  createSubmission: venueCreateSubmissionSchema,
  // Admin create has no questionnaire, so venueConditions is stripped like any unknown key
  create: venueCreateSubmissionSchema.omit({ venueConditions: true }).extend(venueTagFieldSchemas),
  // Regex also keeps the id safe to embed in the Google Places URL path
  placeReselect: z.object({
    placeId: z.string().regex(/^[A-Za-z0-9_-]{10,300}$/, 'placeId 格式不正確'),
    addressChoice: z.enum(['existing', 'google']).optional(),
  }),
  update: z.object({
    name: z
      .string({ error: '場地名稱格式不正確' })
      .min(1, '場地名稱不能為空')
      .max(200, '場地名稱不能超過 200 個字')
      .trim()
      .optional(),
    address: z
      .string({ error: '地址格式不正確' })
      .min(1, '地址不能為空')
      .max(500, '地址不能超過 500 個字')
      .trim()
      .optional(),
    region: venueRegionEnum.optional(),
    nearestMrt: z
      .string({ error: '最近捷運站格式不正確' })
      .max(100, '最近捷運站不能超過 100 個字')
      .trim()
      .optional(),
    mrtWalkMinutes: z
      .number({ error: '步行分鐘數必須是數字' })
      .int('步行分鐘數必須是 0 以上的整數')
      .min(0, '步行分鐘數必須是 0 以上的整數')
      .nullable()
      .optional(),
    capacityRange: venueCapacityRangeEnum.nullable().optional(),
    description: z
      .string({ error: '場地介紹格式不正確' })
      .max(3000, '場地介紹不能超過 3000 個字')
      .trim()
      .optional(),
    hostTags: z
      .array(
        z
          .string({ error: '場地標籤格式不正確' })
          .min(1, '場地標籤不能為空')
          .max(50, '每個場地標籤不能超過 50 個字'),
        { error: '場地標籤格式不正確' }
      )
      .optional(),
    preferredContact: venuePreferredContactEnum.optional(),
    contactUrl: venueContactUrlSchema.optional(),
    bookingFormUrl: venueBookingFormUrlSchema,
    // null clears like [] (null is reserved for legacy docs that never used the field)
    transitStops: transitStopsSchema
      .nullable()
      .optional()
      .transform(v => (v === null ? [] : v)),
    coverPhoto: z.string({ error: '請上傳封面照片' }).url('封面照片網址格式不正確').optional(),
    otherPhotos: z
      .array(z.string({ error: '照片網址格式不正確' }).url('照片網址格式不正確'), {
        error: '照片格式不正確',
      })
      .optional(),
    status: z.enum(['active', 'inactive'], { error: '請選擇有效的場地狀態' }).optional(),
    socialMedia: z
      .object(
        { threads: venueHandleSchema, instagram: venueHandleSchema, line: venueSocialHandle },
        { error: '請填寫社群帳號' }
      )
      .refine(data => Boolean(data.instagram?.trim() || data.threads?.trim()), {
        message: '至少需要填寫 Instagram 或 Threads',
      })
      .optional(),
    ...venueTagFieldSchemas,
    // true = admin confirmed the store suggestions in this save (design-backend §7.4)
    confirmSuggestions: z.boolean({ error: '確認標籤格式不正確' }).optional(),
  }),
};

// Event 相關的 schema
const reservationUrlSchema = z
  .string()
  .trim()
  .url('請輸入正確的網址格式（需以 http:// 或 https:// 開頭）')
  .refine(val => val.startsWith('http://') || val.startsWith('https://'), {
    message: '請輸入正確的網址格式（需以 http:// 或 https:// 開頭）',
  });

const reservationSchema = z
  .object({
    // 空字串正規化為 undefined，避免 .url() 把「清除」誤判成無效網址擋下 400
    url: z.preprocess(val => (val === '' ? undefined : val), reservationUrlSchema.optional()),
    startAt: z
      .object({
        _seconds: z.number(),
        _nanoseconds: z.number(),
      })
      .optional(),
  })
  .refine(data => !data.startAt || data.url, {
    message: '請填寫預約網址，或清空預約日期／時間',
    path: ['url'],
  });

// Repeated query params (?query=a&query=b) arrive as arrays; keep the first one.
const firstQueryString = z.preprocess(
  value => (Array.isArray(value) ? value[0] : value),
  z.string().optional()
);

export const eventSchemas = {
  // Non-numeric (e.g. "2abc") becomes undefined so the service falls back to 10; it clamps the range.
  trending: z.object({
    limit: z.preprocess(value => {
      const raw = Array.isArray(value) ? value[0] : value;
      const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      return Number.isFinite(n) ? n : undefined;
    }, z.number().optional()),
  }),
  search: z.object({
    query: firstQueryString,
    artistName: firstQueryString,
    location: firstQueryString,
  }),
  create: z.object({
    title: z.string().min(1, '標題為必填欄位').max(200, '標題不能超過200個字').trim(),
    description: z.string().max(2000, '描述不能超過 2000 個字').trim().optional(),
    location: z.object({
      name: z.string().min(1, '地點名稱為必填').max(200, '地點名稱不能超過 200 個字').trim(),
      address: z.string().max(500, '地點地址不能超過 500 個字').trim().optional(),
      city: z.string().max(50, '城市名稱不能超過 50 個字').trim().optional(),
      coordinates: z.object({
        lat: z.number(),
        lng: z.number(),
      }),
      placeId: z.string().optional(),
    }),
    datetime: z.object({
      start: z.object({
        _seconds: z.number(),
        _nanoseconds: z.number(),
      }),
      end: z.object({
        _seconds: z.number(),
        _nanoseconds: z.number(),
      }),
    }),
    artistIds: z
      .array(z.string().min(1, '藝人ID不能為空'))
      .min(1, '至少需要選擇一位藝人')
      .max(10, '最多只能選擇 10 位藝人'),
    socialMedia: z
      .object({
        instagram: z.string().transform(normalizeSocialHandles).optional(),
        x: z.string().optional(),
        threads: z.string().transform(normalizeSocialHandles).optional(),
      })
      .refine(data => data.instagram || data.x || data.threads, {
        message: '至少需要填寫一個社群媒體帳號（Instagram、X 或 Threads）',
        path: ['socialMedia'],
      }),
    mainImage: z.string().url('主圖片網址格式不正確').optional(),
    detailImage: z
      .array(z.string().url('詳細圖片網址格式不正確'))
      .max(10, '最多只能上傳10張詳細圖片')
      .optional(),
    reservation: reservationSchema.optional(),
    untilGone: z.boolean().optional(),
    source: z.enum(['import', 'submission']).optional(),
    submitterEmail: submitterEmailSchema,
  }),

  update: z.object({
    title: z
      .string()
      .min(1, '活動標題為必填欄位')
      .max(200, '活動標題不能超過200個字元')
      .trim()
      .optional(),
    description: z.string().max(2000, '活動描述不能超過2000個字元').trim().optional(),
    location: z
      .object({
        name: z.string().min(1, '地點名稱為必填欄位').max(200, '地點名稱不能超過200個字元').trim(),
        address: z.string().max(500, '地點地址不能超過500個字元').trim().optional(),
        city: z.string().max(50, '城市名稱不能超過50個字元').trim().optional(),
        coordinates: z.object({
          lat: z.number(),
          lng: z.number(),
        }),
        placeId: z.string().optional(),
      })
      .optional(),
    datetime: z
      .object({
        start: z.object({
          _seconds: z.number(),
          _nanoseconds: z.number(),
        }),
        end: z.object({
          _seconds: z.number(),
          _nanoseconds: z.number(),
        }),
      })
      .optional(),
    artistIds: z
      .array(z.string().min(1, '藝人ID不能為空'))
      .min(1, '至少需要選擇一位藝人')
      .max(10, '最多只能選擇10位藝人')
      .optional(),
    socialMedia: z
      .object({
        instagram: z.string().transform(normalizeSocialHandles).optional(),
        x: z.string().optional(),
        threads: z.string().transform(normalizeSocialHandles).optional(),
      })
      .refine(data => data.instagram || data.x || data.threads, {
        message: '至少需要填寫一個社群媒體帳號（Instagram、X 或 Threads）',
        path: ['socialMedia'],
      })
      .optional(),
    mainImage: z.string().url('主圖片網址格式不正確').optional(),
    detailImage: z
      .array(z.string().url('詳細圖片網址格式不正確'))
      .max(10, '最多只能上傳10張詳細圖片')
      .optional(),
    reservation: reservationSchema.optional().nullable(),
    untilGone: z.boolean().optional(),
  }),

  review: z
    .object({
      status: z.enum(['approved', 'rejected']),
      reason: optionalReasonSchema,
    })
    .superRefine((data, ctx) => {
      if (data.status === 'rejected' && !data.reason) addReasonRequiredIssue(ctx, ['reason']);
    }),

  // A body-less request must still get the Chinese "required" error on `reason`
  reject: z.preprocess(body => body ?? {}, z.object({ reason: requiredReasonSchema })),

  batchReview: z
    .object({
      updates: z
        .array(
          z.object({
            eventId: firestoreDocIdSchema('eventId'),
            status: z.enum(['approved', 'rejected']),
            reason: optionalReasonSchema,
          })
        )
        .min(1, 'updates 不能為空')
        .max(50, '一次最多更新 50 筆'),
    })
    // 同一批 updates 裡不能有重複的 eventId，否則 service 會依序套用矛盾的狀態、寄出矛盾通知
    .superRefine((data, ctx) => {
      const seen = new Set<string>();
      data.updates.forEach((update, index) => {
        if (seen.has(update.eventId)) {
          ctx.addIssue({
            code: 'custom',
            message: `updates 中 eventId 重複：${update.eventId}`,
            path: ['updates', index, 'eventId'],
          });
        }
        seen.add(update.eventId);
        if (update.status === 'rejected' && !update.reason) {
          addReasonRequiredIssue(ctx, ['updates', index, 'reason']);
        }
      });
    }),
};

// Host preview link: the key travels in the body for publish / claim
export const eventPreviewSchemas = {
  action: z.preprocess(
    body => body ?? {},
    z.object({ k: z.string({ error: '缺少預覽連結的 key' }).min(1, '缺少預覽連結的 key').max(200) })
  ),
};

// Import（貼文半自動匯入）相關的 schema
export const importSchemas = {
  parseCaption: z.object({
    caption: z.string().min(1, '請輸入貼文文案').max(5000, '文案內容過長'),
  }),
  fetchImage: z.object({
    imageUrl: z.string().url('請輸入正確的圖片網址格式').max(2000),
  }),
};

// Admin 相關的 schema
export const adminSchemas = {
  listQuery: z.object({
    search: z.string().optional(),
    slug: z.string().optional(),
    id: z.string().optional(),
    status: z.enum(['pending', 'approved', 'rejected']).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  }),
  venueListQuery: z.object({
    search: z.string().optional(),
    status: z.enum(['pending', 'active', 'inactive', 'rejected']).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  }),
  batchDeleteArtists: z.object({
    ids: z
      .array(z.string().min(1, 'id 不能為空'))
      .min(1, '至少需要 1 筆')
      .max(100, '一次最多刪除 100 筆'),
  }),
};

// Limits are loose enough for real users; they only stop abuse.
// Email uses the same rule as the frontend form so valid-looking input never fails only on the server.
export const contactSchemas = {
  submit: z.object({
    name: z
      .string()
      .trim()
      .min(1, '請輸入暱稱')
      .max(100, '暱稱不能超過 100 個字')
      .refine(v => !/[\r\n]/.test(v), '暱稱不能換行'),
    email: z
      .string()
      .trim()
      .max(254, '信箱不能超過 254 個字')
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, '信箱格式不正確'),
    message: z.string().trim().min(1, '請輸入內容').max(5000, '內容不能超過 5000 個字'),
  }),
};
