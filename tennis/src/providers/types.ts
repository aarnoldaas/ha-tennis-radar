export interface TimeSlot {
  courtId: string;
  courtName: string;
  date: string;           // YYYY-MM-DD
  startTime: string;      // HH:mm
  endTime: string;        // HH:mm
  durationMinutes: number;
  status: 'available' | 'booked' | 'blocked';
  price?: number;
  provider: 'SEB' | 'BT';
}

export interface Booking {
  courtName: string;
  date: string;           // YYYY-MM-DD
  startTime: string;      // HH:mm
  endTime: string;        // HH:mm
  durationMinutes: number;
  price?: string;
  status?: string;
  provider: 'SEB' | 'BT';
  /** Provider order line IDs (SEB `sab_id`). A merged booking keeps every part so it can be cancelled whole. */
  orderIds?: string[];
}

/** A court that appeared in an availability response, even when it has no free time. */
export interface CourtInfo {
  courtId: string;
  courtName: string;
  provider: 'SEB' | 'BT';
}

export interface DetailedAvailability {
  courts: CourtInfo[];
  slots: TimeSlot[];
}

export interface ICourtProvider {
  readonly name: string;
  readonly key: 'SEB' | 'BT';
  getAvailability(dates: string[]): Promise<TimeSlot[]>;
  getAvailabilityDetailed?(dates: string[]): Promise<DetailedAvailability>;
  getBookings?(throughDate?: string): Promise<Booking[]>;
}
