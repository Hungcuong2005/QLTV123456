// Middleware bắt lỗi async để không cần try/catch thủ công
import { catchAsyncErrors } from "../middlewares/catchAsyncErrors.js";

// Middleware xử lý lỗi tùy chỉnh
import ErrorHandler from "../middlewares/errorMiddlewares.js";

// Model mượn sách
import { Borrow } from "../models/borrow.model.js";

// Model sách
import { Book } from "../models/book.model.js";

// Model BookCopy
import BookCopy from "../models/bookCopy.model.js";

// Model người dùng
import { User } from "../models/user.model.js";

// Hàm tính tiền phạt trả sách trễ
import { calculateFine } from "../utils/fineCalculator.js";

// VNPAY
import crypto from "crypto";

/**
 * ===============================
 * ✅ VNPAY HELPERS
 * ===============================
 * ENV cần có:
 * VNP_TMN_CODE=xxxx
 * VNP_HASH_SECRET=xxxx
 * VNP_URL=https://pay.vnpay.vn/vpcpay.html (prod) hoặc sandbox url
 * VNP_RETURN_URL=http://localhost:xxxx/api/payment/vnpay/return
 * APP_BASE_URL=http://localhost:5173 (frontend để redirect sau khi thanh toán)
 */
const sortObject = (obj) => {
  const sorted = {};
  const keys = Object.keys(obj).sort();
  for (const k of keys) sorted[k] = obj[k];
  return sorted;
};

const createVnpayUrl = ({ amountVnd, txnRef, orderInfo, ipAddr }) => {
  const tmnCode = process.env.VNP_TMN_CODE;
  const secretKey = process.env.VNP_HASH_SECRET;
  const vnpUrl = process.env.VNP_URL;
  const returnUrl = process.env.VNP_RETURN_URL;

  if (!tmnCode || !secretKey || !vnpUrl || !returnUrl) {
    throw new Error(
      "Thiếu ENV cấu hình VNPAY (VNP_TMN_CODE/VNP_HASH_SECRET/VNP_URL/VNP_RETURN_URL)."
    );
  }

  const date = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const vnp_CreateDate =
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds());

  // VNPAY dùng đơn vị: *100 (VNĐ -> “xu” theo quy ước VNPAY)
  const vnp_Amount = Math.round(amountVnd) * 100;

  let vnp_Params = {
    vnp_Version: "2.1.0",
    vnp_Command: "pay",
    vnp_TmnCode: tmnCode,
    vnp_Locale: "vn",
    vnp_CurrCode: "VND",
    vnp_TxnRef: txnRef,
    vnp_OrderInfo: orderInfo,
    vnp_OrderType: "other",
    vnp_Amount,
    vnp_ReturnUrl: returnUrl,
    vnp_IpAddr: ipAddr || "127.0.0.1",
    vnp_CreateDate,
  };

  vnp_Params = sortObject(vnp_Params);

  // tạo chuỗi ký
  const signData = new URLSearchParams(vnp_Params).toString();
  const hmac = crypto.createHmac("sha512", secretKey);
  const signed = hmac.update(Buffer.from(signData, "utf-8")).digest("hex");
  vnp_Params.vnp_SecureHash = signed;

  const paymentUrl = `${vnpUrl}?${new URLSearchParams(vnp_Params).toString()}`;
  return paymentUrl;
};

const BORROW_DAYS = 7;
const RENEW_DAYS = 7;
const MAX_RENEWALS = 2;

/**
 * ===============================
 * ✅ HOÀN TẤT TRẢ SÁCH SAU KHI ĐÃ THANH TOÁN (THEO BORROW)
 * ===============================
 * - Update Borrow.returnDate
 * - Update User.borrowedBooks (returned=true)
 * - Update Book.quantity + availability
 * - Update BookCopy.status + currentBorrowId
 *
 * ❗️BẢN NÀY: KHÔNG DÙNG TRANSACTION (chạy được Mongo local standalone)
 */
const finalizeReturnAfterPaid = async ({ borrowId }) => {
  const borrow = await Borrow.findById(borrowId);
  if (!borrow) throw new ErrorHandler("Không tìm thấy thông tin mượn sách.", 404);

  // đã finalize rồi -> tránh double finalize
  if (borrow.returnDate) return borrow;

  const user = await User.findById(borrow.user.id);
  if (!user) throw new ErrorHandler("Không tìm thấy người dùng.", 404);

  // ✅ FIX: nếu Borrow cũ thiếu borrow.book => lấy từ BookCopy.bookId rồi repair lại Borrow
  if (!borrow.book) {
    const bc = await BookCopy.findById(borrow.bookCopy);
    if (!bc) throw new ErrorHandler("Không tìm thấy BookCopy.", 404);
    borrow.book = bc.bookId;
    await borrow.save();
  }

  const book = await Book.findById(borrow.book);
  if (!book) throw new ErrorHandler("Không tìm thấy sách.", 404);

  const bookCopy = await BookCopy.findById(borrow.bookCopy);
  if (!bookCopy) throw new ErrorHandler("Không tìm thấy BookCopy.", 404);

  // 1) Update Borrow
  borrow.returnDate = new Date();
  await borrow.save();

  // 2) Update User snapshot: tìm theo borrowId
  const item = user.borrowedBooks?.find(
    (b) => b.borrowId && b.borrowId.toString() === borrow._id.toString()
  );
  if (item) item.returned = true;
  await user.save();

  // 3) Update BookCopy (có điều kiện để tránh “trả nhầm”)
  const updated = await BookCopy.findOneAndUpdate(
    { _id: bookCopy._id, currentBorrowId: borrow._id },
    { $set: { status: "available", currentBorrowId: null } },
    { new: true }
  );
  if (!updated) {
    throw new ErrorHandler("Trạng thái BookCopy không hợp lệ để trả.", 400);
  }

  // 4) Update Book
  book.quantity = (book.quantity || 0) + 1;
  book.availability = book.quantity > 0;
  await book.save();

  return borrow;
};


/**
 * ===============================
 * 📌 GHI NHẬN VIỆC MƯỢN SÁCH (BOOKCOPY - KHÔNG TRANSACTION)
 * ===============================
 * POST /api/v1/borrow/record/:id
 * body: { email }
 *
 * ✅ Khóa 1 BookCopy available -> borrowed bằng findOneAndUpdate (atomic)
 */
export const recordBorrowedBook = catchAsyncErrors(async (req, res, next) => {
  const { id: bookId } = req.params;
  const { email } = req.body;

  const book = await Book.findById(bookId);
  if (!book) return next(new ErrorHandler("Không tìm thấy sách.", 404));

  const user = await User.findOne({ email, accountVerified: true });
  if (!user) return next(new ErrorHandler("Không tìm thấy người dùng.", 404));

  // (tùy bạn) chặn mượn 2 bản cùng đầu sách:
  const isAlreadyBorrowedSameTitle = user.borrowedBooks?.some(
    (b) => b.bookTitle === book.title && b.returned === false
  );
  if (isAlreadyBorrowedSameTitle) {
    return next(new ErrorHandler("Bạn đã mượn sách này rồi.", 400));
  }

  // ✅ ATOMIC: tìm & khóa 1 cuốn available => borrowed
  const lockedCopy = await BookCopy.findOneAndUpdate(
    { bookId: book._id, status: "available" },
    { $set: { status: "borrowed" } },
    { new: true }
  );

  if (!lockedCopy) return next(new ErrorHandler("Sách đã hết (không còn cuốn available).", 400));

  const dueDate = new Date(Date.now() + BORROW_DAYS * 24 * 60 * 60 * 1000);

  const borrow = await Borrow.create({
    user: { id: user._id, name: user.name, email: user.email },
    book: book._id,
    bookCopy: lockedCopy._id,
    dueDate,
    price: book.price,
    renewCount: 0,
    lastRenewedAt: null,
    payment: {
      method: "cash",
      status: "unpaid",
      amount: 0,
    },
  });

  // set currentBorrowId
  lockedCopy.currentBorrowId = borrow._id;
  await lockedCopy.save();

  // update Book
  book.quantity = Math.max((book.quantity || 0) - 1, 0);
  book.availability = book.quantity > 0;
  await book.save();

  // update User snapshot (đúng schema mới: borrowId)
  user.borrowedBooks.push({
    borrowId: borrow._id,
    returned: false,
    bookTitle: book.title,
    borrowedDate: new Date(),
    dueDate,
    renewCount: 0,
    lastRenewedAt: null,
  });
  await user.save();

  res.status(200).json({
    success: true,
    message: "Ghi nhận mượn sách thành công (theo BookCopy).",
    borrow,
    bookCopyCode: lockedCopy.copyCode,
  });
});

/**
 * ===============================
 * ✅ GIA HẠN MƯỢN (USER)
 * ===============================
 * POST /api/v1/borrow/renew/:borrowId
 */
export const renewBorrowedBook = catchAsyncErrors(async (req, res, next) => {
  const { borrowId } = req.params;
  const user = req.user;

  const borrow = await Borrow.findOne({
    _id: borrowId,
    "user.id": user._id,
    returnDate: null,
  });

  if (!borrow) return next(new ErrorHandler("Không tìm thấy lượt mượn.", 404));

  const dueDate = borrow.dueDate ? new Date(borrow.dueDate) : null;
  if (dueDate && dueDate <= new Date()) {
    return next(new ErrorHandler("Sách đã quá hạn, không thể gia hạn.", 400));
  }

  const currentRenewCount = borrow.renewCount || 0;
  if (currentRenewCount >= MAX_RENEWALS) {
    return next(new ErrorHandler("Đã vượt quá số lần gia hạn.", 400));
  }

  const book = await Book.findById(borrow.book);
  if (!book) return next(new ErrorHandler("Không tìm thấy sách.", 404));

  if (book.holdCount && book.holdCount > 0) {
    return next(new ErrorHandler("Sách đang có người đặt trước, không thể gia hạn.", 400));
  }

  const baseDate = dueDate || new Date();
  const newDueDate = new Date(baseDate.getTime() + RENEW_DAYS * 24 * 60 * 60 * 1000);

  borrow.dueDate = newDueDate;
  borrow.renewCount = currentRenewCount + 1;
  borrow.lastRenewedAt = new Date();
  await borrow.save();

  // update snapshot trong user
  const u = await User.findById(user._id);
  if (u) {
    const item = u.borrowedBooks?.find((b) => b.borrowId?.toString() === borrowId);
    if (item) {
      item.dueDate = newDueDate;
      item.renewCount = (item.renewCount || 0) + 1;
      item.lastRenewedAt = new Date();
      await u.save();
    }
  }

  res.status(200).json({
    success: true,
    message: "Gia hạn mượn sách thành công.",
    dueDate: newDueDate,
    renewCount: borrow.renewCount,
    maxRenewals: MAX_RENEWALS,
  });
});

/**
 * ===============================
 * ✅ PREPARE RETURN PAYMENT (THANH TOÁN THẬT)
 * ===============================
 * POST /api/borrow/return/prepare/:bookId
 * body: { email, method: "cash" | "vnpay" | "zalopay" }
 *
 * - Tính fine tại thời điểm thanh toán
 * - Lưu payment pending
 * - Nếu vnpay: trả về paymentUrl để redirect sang VNPAY
 *
 * ✅ Giữ tham số :bookId để KHÔNG VỠ frontend cũ.
 * ✅ Backend lấy Borrow đang active theo bookId + email.
 */
export const prepareReturnPayment = catchAsyncErrors(async (req, res, next) => {
  const anyId = req.params.borrowId || req.params.bookId; // router đặt tên gì cũng được
  const { email, method } = req.body;

  if (!email) return next(new ErrorHandler("Thiếu email.", 400));
  if (!method) return next(new ErrorHandler("Thiếu phương thức thanh toán.", 400));

  // ✅ ưu tiên hiểu anyId là borrowId trước
  let borrow = await Borrow.findOne({
    _id: anyId,
    "user.email": email,
    returnDate: null,
  });

  // fallback: nếu anyId là bookId (code cũ)
  if (!borrow) {
    borrow = await Borrow.findOne({
      book: anyId,
      "user.email": email,
      returnDate: null,
    });
  }

  if (!borrow) return next(new ErrorHandler("Không tìm thấy thông tin mượn sách.", 400));

  // ✅ FIX: Borrow cũ có thể thiếu borrow.book => lấy từ BookCopy.bookId và repair lại Borrow
  if (!borrow.book) {
    const bc = await BookCopy.findById(borrow.bookCopy);
    if (!bc) return next(new ErrorHandler("Không tìm thấy BookCopy.", 404));
    borrow.book = bc.bookId;
    await borrow.save();
  }

  const book = await Book.findById(borrow.book);
  if (!book) return next(new ErrorHandler("Không tìm thấy sách.", 404));

  const fine = calculateFine(borrow.dueDate);
  const total = (borrow.price || book.price || 0) + (fine || 0);

  borrow.fine = fine;
  borrow.payment = {
    ...borrow.payment,
    method,
    amount: total,
    status: "pending",
  };
  await borrow.save();

  if (method === "cash") {
    return res.status(200).json({
      success: true,
      method,
      amount: total,
      message: "Đã tạo yêu cầu thanh toán tiền mặt. Vui lòng thu tiền và xác nhận.",
      borrowId: borrow._id,
    });
  }

  if (method === "vnpay") {
    const txnRef = `BORROW_${borrow._id.toString()}_${Date.now()}`;
    const ipAddr =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      "127.0.0.1";

    borrow.payment.transactionId = txnRef;
    await borrow.save();

    let paymentUrl;
    try {
      paymentUrl = createVnpayUrl({
        amountVnd: total,
        txnRef,
        orderInfo: `Thanh toan tra sach - Borrow ${borrow._id}`,
        ipAddr,
      });
    } catch (e) {
      return next(new ErrorHandler(e.message || "Không tạo được link VNPAY.", 500));
    }

    return res.status(200).json({
      success: true,
      method,
      amount: total,
      paymentUrl,
      borrowId: borrow._id,
    });
  }

  return next(new ErrorHandler("ZaloPay chưa được tích hợp trong bản sửa này.", 400));
});



/**
 * ===============================
 * ✅ VNPAY RETURN CALLBACK
 * ===============================
 * GET /api/payment/vnpay/return?vnp_...&vnp_SecureHash=...
 */
export const vnpayReturn = catchAsyncErrors(async (req, res, next) => {
  const vnp_Params = { ...req.query };
  const secureHash = vnp_Params.vnp_SecureHash;
  delete vnp_Params.vnp_SecureHash;
  delete vnp_Params.vnp_SecureHashType;

  const secretKey = process.env.VNP_HASH_SECRET;
  if (!secretKey) return next(new ErrorHandler("Thiếu ENV VNP_HASH_SECRET.", 500));

  const sorted = sortObject(vnp_Params);
  const signData = new URLSearchParams(sorted).toString();

  const hmac = crypto.createHmac("sha512", secretKey);
  const signed = hmac.update(Buffer.from(signData, "utf-8")).digest("hex");

  const appBaseUrl = process.env.APP_BASE_URL || "http://localhost:5173";

  // sai chữ ký
  if (signed !== secureHash) {
    return res.redirect(`${appBaseUrl}/payment-result?status=failed&reason=invalid_signature`);
  }

  const responseCode = vnp_Params.vnp_ResponseCode; // "00" là thành công
  const txnRef = vnp_Params.vnp_TxnRef;

  // tìm Borrow theo transactionId đã lưu lúc tạo payment
  const borrow = await Borrow.findOne({ "payment.transactionId": txnRef });
  if (!borrow) {
    return res.redirect(`${appBaseUrl}/payment-result?status=failed&reason=borrow_not_found`);
  }

  if (responseCode !== "00") {
    borrow.payment.status = "failed";
    await borrow.save();
    return res.redirect(`${appBaseUrl}/payment-result?status=failed&reason=vnpay_${responseCode}`);
  }

  // thanh toán thành công
  borrow.payment.status = "paid";
  borrow.payment.paidAt = new Date();
  await borrow.save();

  // hoàn tất trả sách
  try {
    await finalizeReturnAfterPaid({ borrowId: borrow._id.toString() });
  } catch (e) {
    return res.redirect(`${appBaseUrl}/payment-result?status=paid_but_finalize_failed`);
  }

  return res.redirect(`${appBaseUrl}/payment-result?status=success`);
});

/**
 * ===============================
 * ✅ CASH CONFIRM (thu tiền mặt xong mới “trả sách”)
 * ===============================
 * POST /api/borrow/return/cash/confirm/:bookId
 * body: { email }
 *
 * ✅ Giữ :bookId để không vỡ frontend cũ
 */
export const confirmCashPaymentAndReturn = catchAsyncErrors(async (req, res, next) => {
  const anyId = req.params.borrowId || req.params.bookId;
  const { email } = req.body;

  // ✅ ưu tiên anyId là borrowId
  let borrow = await Borrow.findOne({
    _id: anyId,
    "user.email": email,
    returnDate: null,
  });

  // fallback: anyId là bookId (code cũ)
  if (!borrow) {
    borrow = await Borrow.findOne({
      book: anyId,
      "user.email": email,
      returnDate: null,
    });
  }

  if (!borrow) return next(new ErrorHandler("Không tìm thấy thông tin mượn sách.", 400));

  if (borrow.payment?.method !== "cash") {
    return next(new ErrorHandler("Đơn này không phải thanh toán tiền mặt.", 400));
  }

  borrow.payment.status = "paid";
  borrow.payment.paidAt = new Date();
  await borrow.save();

  await finalizeReturnAfterPaid({ borrowId: borrow._id.toString() });

  res.status(200).json({
    success: true,
    message: "Đã xác nhận thanh toán tiền mặt và hoàn tất trả sách.",
  });
});


/**
 * ===============================
 * ❗️TRẢ SÁCH (HÀM CŨ) - ĐỔI HÀNH VI
 * ===============================
 * => giữ để không vỡ code cũ, nhưng chặn.
 */
export const returnBorrowBook = catchAsyncErrors(async (req, res, next) => {
  return next(
    new ErrorHandler(
      "Luồng trả sách đã đổi: hãy gọi API /borrow/return/prepare/:bookId để thanh toán trước.",
      400
    )
  );
});

/**
 * ===============================
 * 📌 LẤY DANH SÁCH SÁCH ĐANG MƯỢN (USER)
 * ===============================
 */
export const borrowedBooks = catchAsyncErrors(async (req, res, next) => {
  const { borrowedBooks } = req.user;

  res.status(200).json({
    success: true,
    borrowedBooks,
  });
});

/**
 * ===============================
 * 📌 LẤY TOÀN BỘ DANH SÁCH MƯỢN (ADMIN)
 * ===============================
 */
export const getBorrowedBooksForAdmin = catchAsyncErrors(async (req, res, next) => {
  const borrowedBooks = await Borrow.find()
    .populate("book", "title author")
    .populate("bookCopy", "copyCode status");

  res.status(200).json({
    success: true,
    borrowedBooks,
  });
});
