// 運行 (Operation) / 日別労働時間 (DailyWorkHours) / 始業・終業 (WorkTime) の API 応答型。
// 出どころは alc-dtako-worker の Rust の型 (serde の JSON 形)。手書きなので、上流の型を
// 変えたらここも直す。

// --- Operations ---

export interface OperationListItem {
  id: string
  unko_no: string
  crew_role: number
  reading_date: string
  operation_date: string | null
  driver_name: string | null
  vehicle_name: string | null
  total_distance: number | null
  safety_score: number | null
  economy_score: number | null
  total_score: number | null
  has_kudgivt: boolean
}

export interface OperationsResponse {
  operations: OperationListItem[]
  total: number
  page: number
  per_page: number
}

export interface Operation {
  id: string
  tenant_id: string
  unko_no: string
  crew_role: number
  reading_date: string
  operation_date: string | null
  office_id: string | null
  vehicle_id: string | null
  driver_id: string | null
  departure_at: string | null
  return_at: string | null
  garage_out_at: string | null
  garage_in_at: string | null
  meter_start: number | null
  meter_end: number | null
  total_distance: number | null
  drive_time_general: number | null
  drive_time_highway: number | null
  drive_time_bypass: number | null
  safety_score: number | null
  economy_score: number | null
  total_score: number | null
  raw_data: Record<string, unknown>
  r2_key_prefix: string | null
  uploaded_at: string
}

export interface OperationFilter {
  date_from?: string
  date_to?: string
  driver_cd?: string
  vehicle_cd?: string
  page?: number
  per_page?: number
}


// --- Daily Work Hours ---

export interface DailyWorkHours {
  id: string
  tenant_id: string
  driver_id: string
  work_date: string
  total_work_minutes: number | null
  total_drive_minutes: number | null
  total_rest_minutes: number | null
  total_distance: number | null
  operation_count: number
  unko_nos: string[] | null
  created_at: string
  updated_at: string
}

export interface DailyHoursFilter {
  driver_id?: string
  date_from?: string
  date_to?: string
  page?: number
  per_page?: number
}

export interface DailyHoursResponse {
  items: DailyWorkHours[]
  total: number
  page: number
  per_page: number
}

// --- Work Times (始業・終業) ---

export interface WorkTimeItem {
  id: string
  driver_id: string
  work_date: string
  unko_no: string
  segment_index: number
  start_at: string
  end_at: string
  work_minutes: number
  labor_minutes: number
}

export interface WorkTimesResponse {
  items: WorkTimeItem[]
  total: number
  page: number
  per_page: number
}
