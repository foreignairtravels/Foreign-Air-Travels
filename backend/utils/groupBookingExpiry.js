import GroupBooking from '../models/groupbookingmodel.js';
import GroupTicket from '../models/groupticketmodel.js';
import { sendGroupBookingStatusEmail } from './groupBookingStatusEmail.js';
import { updateAlHaiderBookingStatus } from './ticketIntegration.js';

export const expirePendingGroupBookings = async () => {
  const now = new Date();
  const expiredBookings = await GroupBooking.find({
    status: { $ne: 'cancelled' },
    confirmedAt: { $exists: false },
    expiresAt: { $lte: now },
  })
    .select('_id ticket stockReserved stockReservedCount +sourceIntegration +sourceBookingId')
    .populate('sourceIntegration', 'provider baseUrl sourceTokenEncrypted')
    .limit(200)
    .lean();

  let expiredCount = 0;
  const sourceCancellationFailures = [];
  for (const booking of expiredBookings) {
    if (booking.sourceBookingId) {
      try {
        if (!booking.sourceIntegration) {
          throw new Error('The source integration is missing.');
        }
        await updateAlHaiderBookingStatus(
          booking.sourceIntegration,
          booking.sourceBookingId,
          'cancelled'
        );
      } catch (error) {
        const failure = {
          bookingId: String(booking._id),
          message: error.message,
        };
        sourceCancellationFailures.push(failure);
        console.error('Al Haider auto-cancellation failed; local booking will still expire.', failure);
      }
    }
    const expired = await GroupBooking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $ne: 'cancelled' },
        confirmedAt: { $exists: false },
        expiresAt: { $lte: now },
      },
      { $set: { status: 'cancelled', stockReserved: false, stockReservedCount: 0, autoCancelledAt: now } },
      { new: true }
    )
      .select('_id ticket user passengers ticketDetails')
      .populate('user', 'name email agencyname')
      .lean();

    if (!expired) continue;

    if (booking.stockReserved) {
      await GroupTicket.findByIdAndUpdate(expired.ticket, {
        $inc: { stock: booking.stockReservedCount || 1 },
      });
    } else {
      const ticket = await GroupTicket.findOne({ _id: expired.ticket, reservedBooking: expired._id });
      if (ticket) {
        ticket.isAvailable = ticket.sourceIntegration
          ? ticket.sourceAvailable && ticket.isActive
          : true;
        ticket.reservedBooking = null;
        await ticket.save();
      }
    }
    await sendGroupBookingStatusEmail(expired, 'cancelled', { automaticCancellation: true });
    expiredCount += 1;
  }

  return { expiredCount, sourceCancellationFailures };
};
