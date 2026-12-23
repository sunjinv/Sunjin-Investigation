import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  Timestamp,
  where,
} from 'firebase/firestore';
import { signInAnonymously } from 'firebase/auth';
import { db, auth } from './firebase';
import { sendEmailNotification } from './emailService';

export const SLOT_TAKEN_ERROR = '이미 예약이 마감된 시간대입니다.';

export class SlotTakenError extends Error {
  constructor(message: string = SLOT_TAKEN_ERROR) {
    super(message);
    this.name = 'SlotTakenError';
  }
}

export enum ReservationStatus {
  PENDING = 'PENDING',
  CONFIRMED = 'CONFIRMED',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED'
}

export interface ReservationData {
  userId?: string | null;
  name: string;
  contact: string;
  category: string;
  date: string; // YYYY-MM-DD
  timeSlot: string;
  status: ReservationStatus;
  notes: string;
  createdAt: Timestamp;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export const buildBookedSlotId = (date: string, timeSlot: string) => `${date}_${timeSlot}`;

export const getOccupiedSlotsByDate = async (date: string): Promise<string[]> => {
  const path = 'booked_slots';
  try {
    const q = query(
      collection(db, path),
      where('date', '==', date),
      limit(50)
    );
    const querySnapshot = await getDocs(q);
    return querySnapshot.docs
      .map(d => d.data().timeSlot)
      .filter((slot): slot is string => typeof slot === 'string');
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
};

export const createReservation = async (data: Omit<ReservationData, 'createdAt'>) => {
  const path = 'reservations';
  const slotId = buildBookedSlotId(data.date, data.timeSlot);
  const slotRef = doc(db, 'booked_slots', slotId);
  const reservationRef = doc(collection(db, path));

  try {
    // 0. Ensure user is authenticated (Stealth Authentication)
    let currentUserId = auth.currentUser?.uid;

    if (!currentUserId) {
      const userCredential = await signInAnonymously(auth);
      currentUserId = userCredential.user.uid;
    }

    const emailPayload: Omit<ReservationData, 'createdAt'> = {
      ...data,
      userId: currentUserId,
      status: ReservationStatus.PENDING,
    };

    await runTransaction(db, async (transaction) => {
      const slotSnap = await transaction.get(slotRef);
      if (slotSnap.exists()) {
        throw new SlotTakenError(SLOT_TAKEN_ERROR);
      }

      transaction.set(slotRef, {
        date: data.date,
        timeSlot: data.timeSlot,
      });

      transaction.set(reservationRef, {
        userId: currentUserId,
        name: data.name,
        contact: data.contact,
        category: data.category,
        date: data.date,
        timeSlot: data.timeSlot,
        status: ReservationStatus.PENDING,
        notes: data.notes,
        createdAt: serverTimestamp(),
      });
    });

    // 이메일 알림 발송 (비동기로 진행하여 예약 완료 처리에 지연이 없도록 함)
    sendEmailNotification(emailPayload).catch(err => console.error('Email notify error:', err));

    return reservationRef.id;
  } catch (error) {
    if (error instanceof SlotTakenError) {
      throw error;
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
};

export const updateReservationStatus = async (
  reservation: { id: string; date: string; timeSlot: string },
  newStatus: ReservationStatus
) => {
  const path = `reservations/${reservation.id}`;
  const reservationRef = doc(db, 'reservations', reservation.id);
  const slotRef = doc(db, 'booked_slots', buildBookedSlotId(reservation.date, reservation.timeSlot));

  try {
    await runTransaction(db, async (transaction) => {
      const [reservationSnap, slotSnap] = await Promise.all([
        transaction.get(reservationRef),
        transaction.get(slotRef),
      ]);

      if (!reservationSnap.exists()) {
        throw new Error('해당 예약 정보를 찾을 수 없습니다.');
      }

      const existingData = reservationSnap.data() as ReservationData;
      transaction.update(reservationRef, { status: newStatus });

      if (
        newStatus === ReservationStatus.CANCELLED &&
        existingData.status !== ReservationStatus.CANCELLED &&
        slotSnap.exists()
      ) {
        transaction.delete(slotRef);
      } else if (
        existingData.status === ReservationStatus.CANCELLED &&
        newStatus !== ReservationStatus.CANCELLED &&
        !slotSnap.exists()
      ) {
        transaction.set(slotRef, {
          date: existingData.date,
          timeSlot: existingData.timeSlot,
        });
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
};

export const deleteReservation = async (
  reservation: { id: string; date: string; timeSlot: string }
) => {
  const path = `reservations/${reservation.id}`;
  const reservationRef = doc(db, 'reservations', reservation.id);
  const slotRef = doc(db, 'booked_slots', buildBookedSlotId(reservation.date, reservation.timeSlot));

  try {
    await runTransaction(db, async (transaction) => {
      const [reservationSnap, slotSnap] = await Promise.all([
        transaction.get(reservationRef),
        transaction.get(slotRef),
      ]);

      if (!reservationSnap.exists()) {
        return;
      }

      const existingData = reservationSnap.data() as ReservationData;
      transaction.delete(reservationRef);

      // Only release slot if the deleted reservation was still holding it
      if (existingData.status !== ReservationStatus.CANCELLED && slotSnap.exists()) {
        transaction.delete(slotRef);
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
};
