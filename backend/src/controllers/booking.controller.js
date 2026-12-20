const { Booking, ParkingZone, ParkingSlot, Vehicle, Wallet, sequelize } = require('../models');
const { successResponse } = require('../utils/response');
const { ValidationError, NotFoundError, InsufficientFundsError } = require('../utils/CustomError');
const { Op } = require('sequelize');

const { writeTransaction, postAmount } = require('../utils/wallet');

const createBooking = async (req, res, next) => {
  let transaction;
  try {
    transaction = await writeTransaction();
    const { zoneId, vehicleId, startTime, endTime } = req.body;
    const userId = req.user.id;
    const [start, end] = timeRange(startTime, endTime);
    if (start < new Date()) throw new ValidationError('Choose a future start time');
    const vehicle = await Vehicle.findOne({ where: { id: vehicleId, userId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!vehicle) throw new ValidationError('Invalid vehicle selected');
    const zone = await ParkingZone.findByPk(zoneId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!zone) throw new NotFoundError('Zone not found');
    const overlap = overlapFilter(start, end);
    if (await Booking.count({ where: { ...overlap, vehicleId }, transaction })) {
      throw new ValidationError('This vehicle already has a booking at that time');
    }
    const { availableSlots, reserved } = await availability(zone, start, end, transaction);
    if (!availableSlots) throw new ValidationError('No bays available for this time');
    const slots = await ParkingSlot.findAll({ where: { zoneId }, transaction });
    const used = new Set(reserved.map(b => b.slotId));
    let slot = slots.find(item => item.status === 'available' && !used.has(item.id));
    if (!slot) {
      const labels = new Set(slots.map(item => item.slotNumber));
      let number = 1;
      while (labels.has('A' + number)) number++;
      slot = await ParkingSlot.create({ zoneId, slotNumber: 'A' + number }, { transaction });
    }
    const totalPrice = Math.round(Number(zone.hourlyRate) * Math.ceil((end - start) / 3600000) * 100) / 100;
    const booking = await Booking.create({ userId, vehicleId, zoneId, slotId: slot.id,
      bookingStart: start, bookingEnd: end, status: 'active', totalPrice }, { transaction });
    await postAmount(userId, 'debit', totalPrice, 'Hourly booking #' + booking.id, transaction);
    await transaction.commit();
    
    successResponse(res, { 
      booking: {
        id: booking.id,
        bookingCode: `BK-${booking.id}`,
        status: booking.status
      } 
    }, 'Booking confirmed successfully');
  } catch (error) {
    if (transaction) await transaction?.rollback();
    console.error('Booking error:', error);
    next(error);
  }
};

const getMyBookings = async (req, res, next) => {
  try {
    const { ParkingZone } = require('../models');
    const bookings = await Booking.findAll({
      where: { userId: req.user.id },
      include: [
        { model: Vehicle, as: 'vehicle', attributes: ['licensePlate', 'model'] },
        { model: ParkingZone, as: 'zone', attributes: ['id', 'name', 'address'] }
      ],
      order: [['id', 'DESC']]
    });
    successResponse(res, { bookings });
  } catch (error) {
    next(error);
  }
};

function timeRange(startTime, endTime) {
  const start = new Date(startTime), end = new Date(endTime);
  if (!startTime || !endTime || !(end > start)) throw new ValidationError('Invalid booking period');
  return [start, end];
}

function overlapFilter(start, end) {
  return { status: 'active', bookingStart: { [Op.lt]: end }, bookingEnd: { [Op.gt]: start } };
}

async function availability(zone, start, end, transaction) {
  const reserved = await Booking.findAll({ where: { zoneId: zone.id, ...overlapFilter(start, end) }, transaction });
  const unavailable = await ParkingSlot.count({ where: { zoneId: zone.id, status: 'maintenance' }, transaction });
  const used = new Set(reserved.map(b => b.slotId)).size;
  return { reserved, availableSlots: Math.max(0, zone.totalCapacity - zone.currentOccupancy - unavailable - used) };
}

const checkAvailability = async (req, res, next) => {
  try {
    const { zoneId, startTime, endTime } = req.query;
    const [start, end] = timeRange(startTime, endTime);
    const zone = await ParkingZone.findByPk(zoneId);
    if (!zone) throw new NotFoundError('Zone not found');
    const { availableSlots } = await availability(zone, start, end);
    successResponse(res, { availableSlots, isAvailable: availableSlots > 0, zoneName: zone.name, hourlyRate: zone.hourlyRate });
  } catch (error) {
    next(error);
  }
};

const { Subscription } = require('../models');

const purchaseSubscription = async (req, res, next) => {
  let transaction;
  try {
    transaction = await writeTransaction();
    const { planType, zoneId } = req.body;
    const userId = req.user.id;

    // Calculate dates
    const startDate = new Date();
    const endDate = new Date();
    if (planType === 'weekly') endDate.setDate(endDate.getDate() + 7);
    else if (planType === 'monthly') endDate.setDate(endDate.getDate() + 30);
    else throw new ValidationError('Invalid plan type');

    const zone = await ParkingZone.findByPk(zoneId, { transaction });
    if (!zone) throw new NotFoundError('Zone not found');
    const days = planType === 'monthly' ? 30 : 7;
    const price = Math.round(Number(zone.hourlyRate) * 10 * days * 0.4);
    // Create Subscription
    const subscription = await Subscription.create({
      userId,
      passType: planType, // Mapped to passType
      zoneId: zoneId || null,
      startDate,
      endDate,
      price,
      status: 'active',
      qrCode: `MCD-SUB-${Math.random().toString(36).substr(2, 9).toUpperCase()}`
    }, { transaction });

    await postAmount(userId, 'debit', price, 'Parking pass #' + subscription.id, transaction);
    await transaction.commit();
    successResponse(res, { subscription }, 'Subscription purchased successfully');
  } catch (error) {
    await transaction?.rollback();
    next(error);
  }
};

const getMySubscriptions = async (req, res, next) => {
  try {
    const subscriptions = await Subscription.findAll({
      where: { userId: req.user.id },
      include: [{ model: ParkingZone, as: 'zone', attributes: ['name'] }],
      order: [['id', 'DESC']]
    });
    successResponse(res, { subscriptions });
  } catch (error) {
    next(error);
  }
};

const scanBooking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const booking = await Booking.findOne({ where: { id, userId: req.user.id } });

    if (!booking) {
      throw new NotFoundError('Booking not found');
    }

    if (booking.status === 'cancelled' || booking.status === 'expired') {
        throw new ValidationError('Booking is not valid for scanning');
    }

    // Update status and entry time
    await booking.update({
        status: 'active',
        entryTime: new Date()
    });

    successResponse(res, { 
        booking,
        entryTime: booking.entryTime 
    }, 'Booking scanned successfully');
  } catch (error) {
    next(error);
  }
};

// ... (previous code)

const scanSubscription = async (req, res, next) => {
  try {
    const { id } = req.params;
    const subscription = await Subscription.findOne({ where: { id, userId: req.user.id } });

    if (!subscription) {
      throw new NotFoundError('Subscription not found');
    }

    if (subscription.status !== 'active') {
        throw new ValidationError('Subscription is not active');
    }

    const today = new Date();
    const endDate = new Date(subscription.endDate);
    if (today > endDate) {
         subscription.status = 'expired';
         await subscription.save();
         throw new ValidationError('Subscription has expired');
    }

    // Since subscription is unlimited access, we just log the scan or return success
    // We can verify if user is already "in" or "out" if we tracked entry state for subs
    // But for now, valid subscription = Open Gate.

    successResponse(res, { 
        subscription,
        validity: 'Valid'
    }, 'Subscription scanned successfully. Access Granted.');
  } catch (error) {
    next(error);
  }
};

// ... (previous code)

const cancelSubscription = async (req, res, next) => {
  let transaction;
  try {
    transaction = await writeTransaction();
    const { id } = req.params;
    const subscription = await Subscription.findOne({ where: { id, userId: req.user.id }, transaction, lock: transaction.LOCK.UPDATE });

    if (!subscription) {
        throw new NotFoundError('Subscription not found');
    }

    if (subscription.status !== 'active') {
        throw new ValidationError('Subscription is not active');
    }

    // Check 5-day cancellation policy
    const startDate = new Date(subscription.startDate);
    const now = new Date();
    const diffTime = Math.abs(now - startDate);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)); 
    
    if (diffDays > 5) {
        throw new ValidationError('Cancellation period (5 days) has expired.');
    }

    const price = parseFloat(subscription.price);
    const refundAmount = Math.round(price * 100 / 6) / 100;
      await postAmount(req.user.id, 'refund', refundAmount, 'Refund for subscription #' + subscription.id, transaction);
      await subscription.update({ status: 'cancelled' }, { transaction });
      await transaction.commit();

    successResponse(res, { 
        subscription,
        refundAmount,
        message: `Subscription cancelled. ₹${refundAmount.toFixed(2)} refunded to wallet.`
    });

  } catch (error) {
    await transaction?.rollback();
    next(error);
  }
};

const cancelBooking = async (req, res, next) => {
    let transaction;
    try {
      transaction = await writeTransaction();
      const { id } = req.params;
      const booking = await Booking.findOne({ where: { id, userId: req.user.id }, transaction, lock: transaction.LOCK.UPDATE });
  
      if (!booking) {
          throw new NotFoundError('Booking not found');
      }
  
      if (booking.status !== 'active') {
          throw new ValidationError('Booking is not active');
      }
  
      // Check 5-day cancellation policy (based on bookingStart)
      const startDate = new Date(booking.bookingStart);
      const now = new Date();
      const diffTime = Math.abs(now - startDate);
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)); 
      
      if (diffDays > 5) {
          throw new ValidationError('Cancellation period (5 days) has expired.');
      }
  
      const price = parseFloat(booking.totalPrice);
      const refundAmount = Math.round(price * 100 / 6) / 100;
      await postAmount(req.user.id, 'refund', refundAmount, 'Refund for booking #' + booking.id, transaction);
      await booking.update({ status: 'cancelled' }, { transaction });
      await transaction.commit();
  
      successResponse(res, { 
          booking,
          refundAmount,
          message: `Booking cancelled. ₹${refundAmount.toFixed(2)} refunded to wallet.`
      });
  
    } catch (error) {
      await transaction?.rollback();
      next(error);
    }
};

module.exports = {
  createBooking,
  getMyBookings,
  checkAvailability,
  purchaseSubscription,
  getMySubscriptions,
  scanBooking,
  scanSubscription,
  cancelSubscription,
  cancelBooking
};
