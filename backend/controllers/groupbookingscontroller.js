import mongoose from 'mongoose';
import GroupBooking from '../models/groupbookingmodel.js';
import GroupTicket from '../models/groupticketmodel.js';
import { TicketIntegration } from '../models/ticketintegrationmodel.js';
import { expirePendingGroupBookings } from '../utils/groupBookingExpiry.js';
import { uploadImageBuffer } from '../utils/cloudinary.js';
import { sendGroupBookingStatusEmail } from '../utils/groupBookingStatusEmail.js';
import {
  createAlHaiderBooking,
  updateAlHaiderBookingStatus,
} from '../utils/ticketIntegration.js';

const bookingStatuses = ['pending', 'processing', 'on_hold', 'confirmed', 'cancelled', 'completed'];
const BOOKING_HOLD_MS = 2 * 60 * 60 * 1000;
const passengerTypes = ['adult', 'child', 'infant'];
const passengerCountFields = { adult: 'adults', child: 'children', infant: 'infants' };
const validDate = (value) => !Number.isNaN(new Date(value).getTime());
const syncAlHaiderBookingStatus = async (integrationId, bookingId, status) => {
  const integration = await TicketIntegration.findById(integrationId)
    .select('provider baseUrl sourceTokenEncrypted');
  if (!integration) throw new Error('The connected Al Haider integration was not found.');
  await updateAlHaiderBookingStatus(integration, bookingId, status);
};

const populateBooking = (query) => query
  .populate('user', 'name email number agencyname')
  .populate('ticket', 'airline airlineLogo groupName pnr departureDate segments baggage mealAvailable currency adultFare childFare infantFare infantPriceOnCall');

const getTicketSnapshot = (ticket) => ({
  airline: ticket.airlineId?.name || ticket.airline,
  airlineLogo: ticket.airlineId?.logo || ticket.airlineLogo || '',
  category: ticket.category?.name || 'Group ticket',
  groupName: ticket.groupName,
  pnr: ticket.pnr || '',
  departureDate: ticket.departureDate,
  segments: ticket.segments.map((segment) => ({
    from: segment.from,
    to: segment.to,
    flightNumber: segment.flightNumber,
    departureTime: segment.departureTime,
    arrivalTime: segment.arrivalTime,
  })),
  baggage: ticket.baggage,
  mealAvailable: ticket.mealAvailable,
  currency: ticket.currency,
  adultFare: ticket.adultFare,
  childFare: ticket.childFare,
  infantFare: ticket.infantFare,
  infantPriceOnCall: ticket.infantPriceOnCall,
});

export const createGroupBooking = async (req, res) => {
  let reservedTicketId;
  let bookingId;
  let bookingCreated = false;
  let stockReserved = false;
  let stockReservedCount = 0;
  let sourceIntegration;
  let sourceBookingId = '';
  try {
    await expirePendingGroupBookings();
    const bookingData = req.body.booking ? JSON.parse(req.body.booking) : req.body;
    const { ticketId, passengerCounts, passengers, contactPhone } = bookingData;
    const invoiceLogoSource = bookingData.invoiceLogoSource || 'upload';
    if (!['upload', 'profile'].includes(invoiceLogoSource)) {
      return res.status(400).json({ success: false, message: 'Select a valid invoice logo source.' });
    }
    if (invoiceLogoSource === 'profile' && !req.user.companyLogo) {
      return res.status(400).json({ success: false, message: 'No company logo is saved in your profile.' });
    }
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ success: false, message: 'Select a valid group ticket.' });
    }

    const counts = {
      adults: Number(passengerCounts?.adults),
      children: Number(passengerCounts?.children || 0),
      infants: Number(passengerCounts?.infants || 0),
    };
    if (!Number.isInteger(counts.adults) || counts.adults < 0
      || !Number.isInteger(counts.children) || counts.children < 0
      || !Number.isInteger(counts.infants) || counts.infants < 0) {
      return res.status(400).json({ success: false, message: 'Enter valid passenger counts.' });
    }
    if (counts.adults > 9) {
      return res.status(400).json({ success: false, message: 'A booking can include a maximum of 9 adults.' });
    }
    if (counts.infants > counts.adults) {
      return res.status(400).json({ success: false, message: 'Infants cannot exceed the number of adults. Add an adult first.' });
    }
    if (counts.adults + counts.children + counts.infants === 0) {
      return res.status(400).json({ success: false, message: 'Add at least one passenger.' });
    }
    const ticketCount = counts.adults + counts.children + counts.infants;
    if (counts.adults === 0 && counts.children > 0 && counts.infants < 2) {
      return res.status(400).json({ success: false, message: 'A booking with a child and no adults must include at least 2 infants.' });
    }
    if (!Array.isArray(passengers) || passengers.length !== counts.adults + counts.children + counts.infants) {
      return res.status(400).json({ success: false, message: 'Passenger details must match the passenger counts.' });
    }
    if (!String(contactPhone || '').trim()) {
      return res.status(400).json({ success: false, message: 'Customer contact number is required.' });
    }
    for (const type of passengerTypes) {
      const actualCount = passengers.filter((passenger) => passenger.type === type).length;
      if (actualCount !== counts[passengerCountFields[type]]) {
        return res.status(400).json({ success: false, message: 'Passenger types must match the selected counts.' });
      }
    }
    const datesValid = passengers.every((passenger) => [
      passenger.dateOfBirth,
      passenger.passportExpiry,
      passenger.passportIssueDate,
    ].every(validDate));
    if (!datesValid) {
      return res.status(400).json({ success: false, message: 'Enter valid passenger birth and passport dates.' });
    }

    bookingId = new mongoose.Types.ObjectId();
    let reservedTicket = await GroupTicket.findOneAndUpdate(
      { _id: ticketId, isActive: true, isAvailable: { $ne: false }, stock: { $gte: ticketCount } },
      { $inc: { stock: -ticketCount } },
      { new: true }
    );
    if (reservedTicket) {
      stockReserved = true;
      stockReservedCount = ticketCount;
    } else {
      reservedTicket = await GroupTicket.findOneAndUpdate(
        { _id: ticketId, isActive: true, isAvailable: { $ne: false }, stock: { $exists: false } },
        { $set: { isAvailable: false, reservedBooking: bookingId } },
        { new: true }
      );
    }
    if (!reservedTicket) {
      const exists = await GroupTicket.exists({ _id: ticketId, isActive: true });
      return res.status(exists ? 409 : 404).json({
        success: false,
        message: exists ? 'This ticket is no longer available.' : 'Group ticket not found.',
      });
    }
    reservedTicketId = reservedTicket._id;
    const ticket = await reservedTicket.populate([
      { path: 'category', select: 'name' },
      { path: 'airlineId', select: 'name logo' },
      { path: 'sourceIntegration', select: 'provider baseUrl isActive sourceTokenEncrypted' },
    ]);
    if (ticket.sourceIntegration) {
      if (ticket.sourceIntegration.provider !== 'alhaider') {
        throw new Error('This connected ticket source does not provide a documented booking API.');
      }
      if (!ticket.sourceIntegration.isActive) {
        throw new Error('The connected ticket source is disabled. Try again after the administrator enables it.');
      }
      sourceIntegration = ticket.sourceIntegration;
      sourceBookingId = await createAlHaiderBooking(
        sourceIntegration,
        ticket.sourceTicketId,
        {
          user: req.user,
          contactPhone: String(contactPhone).trim(),
          passengerCounts: counts,
          passengers,
        }
      );
    }

    const invoiceLogo = invoiceLogoSource === 'profile'
      ? req.user.companyLogo
      : req.file
        ? (await uploadImageBuffer(req.file.buffer, 'foreignairtravel/booking-logos')).url
        : '';
    const infantPriceOnCall = Boolean(ticket.infantPriceOnCall);
    const totalPrice = (counts.adults * ticket.adultFare)
      + (counts.children * ticket.childFare)
      + (infantPriceOnCall ? 0 : counts.infants * ticket.infantFare);

    const expiresAt = new Date(Date.now() + BOOKING_HOLD_MS);
    const booking = await GroupBooking.create({
      _id: bookingId,
      user: req.user._id,
      ticket: ticket._id,
      ...(sourceIntegration ? {
        sourceIntegration: sourceIntegration._id,
        sourceBookingId,
      } : {}),
      invoiceLogo,
      ticketDetails: getTicketSnapshot(ticket),
      passengerCounts: counts,
      passengers,
      contactPhone: String(contactPhone).trim(),
      totalPrice,
      infantPriceOnCall,
      stockReserved,
      stockReservedCount,
      expiresAt,
    });
    bookingCreated = true;

    const responseBooking = await populateBooking(GroupBooking.findById(booking._id)).lean();
    const emailSent = await sendGroupBookingStatusEmail(responseBooking, 'on_hold');
    const responseMessage = infantPriceOnCall && counts.infants
      ? 'Booking submitted. The ticket is reserved for 2 hours while awaiting admin confirmation. Infant fare is on call.'
      : 'Booking submitted. The ticket is reserved for 2 hours while awaiting admin confirmation.';
    res.status(201).json({
      success: true,
      message: emailSent ? responseMessage : `${responseMessage} The booking email could not be sent.`,
      emailSent,
      data: responseBooking,
    });
  } catch (error) {
    let message = error.message;
    if (reservedTicketId && bookingId && !bookingCreated) {
      if (sourceBookingId && sourceIntegration) {
        try {
          await updateAlHaiderBookingStatus(sourceIntegration, sourceBookingId, 'cancelled');
        } catch (cancelError) {
          message = `${message} The Al Haider booking ${sourceBookingId} could not be canceled automatically: ${cancelError.message}`;
        }
      }
      if (stockReserved) {
        await GroupTicket.findByIdAndUpdate(reservedTicketId, { $inc: { stock: stockReservedCount } });
      } else {
        const reservedTicket = await GroupTicket.findOne({
          _id: reservedTicketId,
          reservedBooking: bookingId,
        });
        if (reservedTicket) {
          reservedTicket.isAvailable = reservedTicket.sourceIntegration
            ? reservedTicket.sourceAvailable && reservedTicket.isActive
            : true;
          reservedTicket.reservedBooking = null;
          await reservedTicket.save();
        }
      }
    }
    res.status(400).json({ success: false, message });
  }
};

export const getMyGroupBookings = async (req, res) => {
  try {
    await expirePendingGroupBookings();
    const bookings = await populateBooking(GroupBooking.find({ user: req.user._id }).sort({ createdAt: -1 })).lean();
    res.json({ success: true, data: bookings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const updateMyGroupBookingStatus = async (req, res) => {
  try {
    await expirePendingGroupBookings();
    const { id } = req.params;
    const { status } = req.body;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
    if (status !== 'on_hold') {
      return res.status(403).json({ success: false, message: 'Only the administrator can change or cancel a booking.' });
    }

    const booking = await GroupBooking.findOne({ _id: id, user: req.user._id });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (['cancelled', 'completed'].includes(booking.status)) {
      return res.status(409).json({ success: false, message: 'This booking can no longer be changed.' });
    }
    if (booking.expiresAt && booking.expiresAt <= new Date()) {
      return res.status(409).json({ success: false, message: 'The 2-hour booking hold has expired.' });
    }
    const updatedBooking = await GroupBooking.findOneAndUpdate(
      {
        _id: booking._id,
        user: req.user._id,
        status: booking.status,
        ...(booking.expiresAt ? { expiresAt: { $gt: new Date() } } : {}),
      },
      { $set: { status } },
      { new: true }
    );
    if (!updatedBooking) {
      await expirePendingGroupBookings();
      return res.status(409).json({ success: false, message: 'This booking can no longer be changed.' });
    }
    res.json({ success: true, message: 'Booking placed on hold.', data: updatedBooking });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getAdminGroupBookings = async (req, res) => {
  try {
    await expirePendingGroupBookings();
    const bookings = await populateBooking(GroupBooking.find().sort({ createdAt: -1 })).lean();
    res.json({ success: true, data: bookings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const updateAdminGroupBookingStatus = async (req, res) => {
  try {
    await expirePendingGroupBookings();
    const { id } = req.params;
    const { status } = req.body;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: 'Invalid booking id.' });
    if (!bookingStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Select a valid booking status.' });
    }

    const currentBooking = await GroupBooking.findById(id)
      .select('+sourceIntegration +sourceBookingId')
      .populate('user', 'name email agencyname');
    if (!currentBooking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (currentBooking.status === 'cancelled' && status !== 'cancelled') {
      return res.status(409).json({ success: false, message: 'A cancelled booking cannot be reactivated.' });
    }
    const awaitingConfirmation = !currentBooking.confirmedAt && currentBooking.status !== 'cancelled';
    if (currentBooking.expiresAt && currentBooking.expiresAt <= new Date() && awaitingConfirmation) {
      await expirePendingGroupBookings();
      return res.status(409).json({ success: false, message: 'The 2-hour booking hold has expired.' });
    }

    const shouldRestoreStock = status === 'cancelled'
      && currentBooking.status !== 'cancelled'
      && currentBooking.stockReserved;
    const stockToRestore = currentBooking.stockReservedCount || 1;
    const booking = await GroupBooking.findOneAndUpdate(
      {
        _id: id,
        status: currentBooking.status,
        confirmedAt: currentBooking.confirmedAt,
        ...(currentBooking.expiresAt && awaitingConfirmation
          ? { expiresAt: { $gt: new Date() } }
          : {}),
      },
      {
        $set: {
          status,
          ...(status === 'cancelled' ? { stockReserved: false, stockReservedCount: 0 } : {}),
          ...(status === 'confirmed' && !currentBooking.confirmedAt ? { confirmedAt: new Date() } : {}),
        },
      },
      { new: true, runValidators: true }
    );
    if (!booking) {
      await expirePendingGroupBookings();
      return res.status(409).json({ success: false, message: 'This booking status changed. Refresh and try again.' });
    }
    const statusChanged = currentBooking.status !== status;
    let sourceCancellationWarning = '';
    if (statusChanged && currentBooking.sourceBookingId && ['confirmed', 'cancelled'].includes(status)) {
      try {
        await syncAlHaiderBookingStatus(
          currentBooking.sourceIntegration,
          currentBooking.sourceBookingId,
          status
        );
      } catch (sourceError) {
        if (status === 'cancelled') {
          sourceCancellationWarning = ` Your local booking was cancelled, but Al Haider could not cancel its reservation. Cancel it manually on Al Haider: ${sourceError.message}`;
        } else {
          const rollback = {
            $set: {
              status: currentBooking.status,
              stockReserved: currentBooking.stockReserved,
              stockReservedCount: currentBooking.stockReservedCount || 0,
            },
            ...(currentBooking.confirmedAt ? {} : { $unset: { confirmedAt: 1 } }),
          };
          if (currentBooking.confirmedAt) {
            rollback.$set.confirmedAt = currentBooking.confirmedAt;
          }
          const rolledBack = await GroupBooking.updateOne(
            { _id: booking._id, status: booking.status, confirmedAt: booking.confirmedAt },
            rollback
          );
          return res.status(502).json({
            success: false,
            message: rolledBack.modifiedCount
              ? `Local booking status was not changed because Al Haider could not be updated: ${sourceError.message}`
              : `Al Haider could not be updated and the local booking status changed concurrently. Check both booking records: ${sourceError.message}`,
          });
        }
      }
    }
    if (shouldRestoreStock) {
      await GroupTicket.findByIdAndUpdate(booking.ticket, { $inc: { stock: stockToRestore } });
    } else if (status === 'cancelled' && currentBooking.status !== 'cancelled') {
      const reservedTicket = await GroupTicket.findOne({
        _id: booking.ticket,
        reservedBooking: booking._id,
      });
      if (reservedTicket) {
        reservedTicket.isAvailable = reservedTicket.sourceIntegration
          ? reservedTicket.sourceAvailable && reservedTicket.isActive
          : true;
        reservedTicket.reservedBooking = null;
        await reservedTicket.save();
      }
    }
    const emailSent = statusChanged && ['confirmed', 'cancelled'].includes(status)
      ? await sendGroupBookingStatusEmail(currentBooking, status)
      : undefined;
    res.json({
      success: true,
      message: emailSent === false
        ? `Booking status updated, but the customer email could not be sent.${sourceCancellationWarning}`
        : `Booking status updated.${sourceCancellationWarning}`,
      ...(emailSent === undefined ? {} : { emailSent }),
      data: booking,
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

export const expireGroupBookings = async (req, res) => {
  try {
    const result = await expirePendingGroupBookings();
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
