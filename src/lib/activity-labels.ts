/**
 * The Persian name of every action code the code base logs (logActivity,
 * src/lib/activity-log.ts), for every screen that shows the activity log: the
 * CRM page, the dashboard and the users page. A code without a name shows as
 * «فعالیت», never as the code. Plain data, used on both sides.
 */
export const ACTIVITY_LABELS: Record<string, string> = {
  CREATE_USER: 'ایجاد کاربر',
  UPDATE_SNAPPPAY_SETTINGS: 'تنظیمات اسنپ‌پی',
  SNAPPPAY_SETTLEMENT: 'تسویه اسنپ‌پی',
  UNDO_SNAPPPAY_SETTLEMENT: 'برگرداندن تسویه اسنپ‌پی',
  CORRECT_SNAPPPAY_AMOUNT: 'اصلاح مبلغ اسنپ‌پی',
  APPLY_SNAPPPAY_RATES: 'محاسبه دوباره کمیسیون اسنپ‌پی',
  UPDATE_SNAPPPAY_TRACKING_CODE: 'ویرایش کد پیگیری اسنپ‌پی',
  UPDATE_MOADIAN_SETTINGS: 'تنظیمات سامانه مودیان',
  UPDATE_MOADIAN_CREDENTIALS: 'گواهی سامانه مودیان',
  MOADIAN_SEND: 'ارسال به سامانه مودیان',
  MOADIAN_CANCEL: 'ابطال صورتحساب مودیان',
  UPDATE_USER: 'ویرایش کاربر',
  UPDATE_ROLE: 'تغییر نقش کاربر',
  DELETE_USER: 'حذف کاربر',
  ACTIVATE_USER: 'فعال‌سازی کاربر',
  DEACTIVATE_USER: 'غیرفعال‌سازی کاربر',
  SET_PASSWORD: 'تعیین رمز عبور توسط مدیر',
  CHANGE_PASSWORD: 'تغییر رمز عبور',
  RESET_PASSWORD: 'بازیابی رمز عبور',
  UPDATE_PROFILE: 'ویرایش پروفایل',
  ATTACH_RECEIPT: 'ضمیمهٔ رسید',
  REPLACE_RECEIPT: 'تعویض رسید',
  REMOVE_RECEIPT: 'حذف رسید',
  SETTLE_OUTSIDE: 'تسویهٔ فاکتور امانی بیرون از سیستم',
  UPDATE_PAYROLL: 'ویرایش فیش حقوقی',
  CANCEL_SALARY_ADVANCE: 'لغو مساعده',
  // Claude's ERP connector, with a person's own key (src/lib/erp-api-personal.ts).
  API_KEY_CREATED: 'ساخت کلید کلاد',
  API_KEY_REVOKED: 'باطل کردن کلید کلاد',
  API_DEPOSIT: 'واریز با کلاد',
  API_EXPENSE: 'هزینه با کلاد',
  API_TRANSFER: 'انتقال وجه با کلاد',
  API_ADJUST_BALANCE: 'اصلاح موجودی با کلاد',
  API_BANK_CHECK: 'ثبت موجودی بانک با کلاد',
  API_UPDATE_EXPENSE: 'ویرایش هزینه با کلاد',
  API_DELETE_EXPENSE: 'حذف هزینه با کلاد',
  API_CREATE_CUSTOMER: 'ثبت مشتری با کلاد',
  API_CREATE_ORDER: 'ثبت سفارش با کلاد',
  API_ORDER_PAYMENT: 'ثبت پرداخت سفارش با کلاد',
  API_RETURN: 'مرجوعی با کلاد',
  API_TRANSFER_STOCK: 'انتقال کالا با کلاد',
  API_CREATE_SUPPLIER: 'ثبت تأمین‌کننده با کلاد',
  API_CREATE_PRODUCT: 'ثبت کالا با کلاد',
  API_CREATE_PURCHASE_ORDER: 'ثبت سفارش خرید با کلاد',
  API_PAY_PURCHASE_ORDER: 'پرداخت سفارش خرید با کلاد',
  API_ADD_PURCHASE_ORDER_COST: 'هزینهٔ تازهٔ سفارش خرید با کلاد',
};

export function activityLabel(action: string | null | undefined): string {
  return (action && ACTIVITY_LABELS[action]) || 'فعالیت';
}
