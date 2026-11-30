import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { sendTelegramMessage } from '@/lib/telegram/notify';
import { format } from 'date-fns';
import { th } from 'date-fns/locale';

export const maxDuration = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

const typeMap: Record<string, string> = {
  sick: 'ป่วย',
  personal: 'กิจ',
  maternity: 'คลอด',
  religious: 'ศาสนา',
  other: 'อื่นๆ',
};

const MAX_NAMES_PER_GROUP = 15;

export async function GET(request: NextRequest) {
  try {
    // Verify cron secret
    const authHeader = request.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;

    if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // วันที่ตามเวลาไทย (คอลัมน์วันที่เป็น @db.Date จึงใช้ UTC midnight เหมือน /api/hr/dashboard)
    const nowThailand = new Date(
      new Date().toLocaleString('en-US', { timeZone: 'Asia/Bangkok' })
    );
    const today = new Date(
      Date.UTC(nowThailand.getFullYear(), nowThailand.getMonth(), nowThailand.getDate())
    );
    const tomorrow = new Date(today.getTime() + DAY_MS);

    // ไม่แจ้งเตือนวันเสาร์-อาทิตย์
    const dayOfWeek = today.getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      return NextResponse.json({ success: true, skipped: 'weekend' });
    }

    // ไม่แจ้งเตือนวันหยุด
    const todayHoliday = await prisma.holiday.findFirst({
      where: { date: { gte: today, lt: tomorrow } },
    });
    if (todayHoliday) {
      return NextResponse.json({
        success: true,
        skipped: 'holiday',
        holiday: todayHoliday.name,
      });
    }

    const totalTeachers = await prisma.teacher.count({
      where: { isActive: true },
    });

    // ใบลาที่มีวันลาตรงกับวันนี้ (รอตรวจสอบ / ตรวจสอบแล้ว / อนุมัติแล้ว)
    const leavesToday = await prisma.leave.findMany({
      where: {
        status: { in: ['pending', 'reviewed', 'approved'] },
        leaveDays: { some: { date: { gte: today, lt: tomorrow } } },
      },
      include: {
        teacher: {
          select: { id: true, title: true, firstName: true, lastName: true },
        },
        leaveDays: {
          where: { date: { gte: today, lt: tomorrow } },
        },
      },
      orderBy: { startDate: 'asc' },
    });

    const confirmedLeaves = leavesToday.filter(
      (leave) => leave.status === 'reviewed' || leave.status === 'approved'
    );
    const pendingLeavesToday = leavesToday.filter(
      (leave) => leave.status === 'pending'
    );

    // นับครูไม่ซ้ำคน (กันกรณีครูคนเดียวมีหลายใบในวันเดียว เช่น ครึ่งเช้า + ครึ่งบ่าย)
    const teachersOnLeave = new Set(leavesToday.map((leave) => leave.teacher.id));

    const leavesTomorrow = await prisma.leave.count({
      where: {
        status: 'approved',
        startDate: { lte: tomorrow },
        endDate: { gte: tomorrow },
      },
    });

    // รอ HR ตรวจ (pending) และรอ ผอ. อนุมัติ (reviewed)
    const [pendingCount, reviewedCount, unprintedCount] = await Promise.all([
      prisma.leave.count({ where: { status: 'pending' } }),
      prisma.leave.count({ where: { status: 'reviewed' } }),
      prisma.leave.count({ where: { status: 'approved', printedAt: null } }),
    ]);

    let message = `📊 <b>สรุปประจำวัน</b>\n\n`;
    message += `วันที่: ${formatThaiDate(today)}\n\n`;

    if (leavesToday.length === 0) {
      message += `✅ <b>วันนี้ไม่มีครูลา</b>\n`;
      message += `มาปฏิบัติงานครบ ${totalTeachers} คน\n\n`;
    } else {
      const attending = totalTeachers - teachersOnLeave.size;
      message += `👥 มาปฏิบัติงาน: <b>${attending}</b> คน\n`;
      message += `🏖 ลาวันนี้: <b>${teachersOnLeave.size}</b> คน\n\n`;

      if (confirmedLeaves.length > 0) {
        message += `<b>✅ ตรวจสอบแล้ว/อนุมัติแล้ว (${confirmedLeaves.length})</b>\n`;
        message += formatLeaveList(confirmedLeaves);
        message += `\n`;
      }

      if (pendingLeavesToday.length > 0) {
        message += `<b>⏳ รอตรวจสอบ (${pendingLeavesToday.length})</b>\n`;
        message += formatLeaveList(pendingLeavesToday);
        message += `\n`;
      }
    }

    message += `📅 ลาพรุ่งนี้: ${leavesTomorrow} คน\n`;
    message += `⏳ รอตรวจสอบ: ${pendingCount} ใบ\n`;
    message += `📝 รอ ผอ. อนุมัติ: ${reviewedCount} ใบ\n`;

    if (unprintedCount > 0) {
      message += `🖨 รอพิมพ์: ${unprintedCount} ใบ\n`;
    }

    await sendTelegramMessage(message);

    return NextResponse.json({
      success: true,
      type: 'daily_summary',
      stats: {
        totalTeachers,
        leavesToday: teachersOnLeave.size,
        confirmedToday: confirmedLeaves.length,
        pendingToday: pendingLeavesToday.length,
        leavesTomorrow,
        pendingCount,
        reviewedCount,
        unprintedCount,
      },
    });
  } catch (error) {
    console.error('Cron daily summary failed:', error);
    return NextResponse.json(
      { error: 'Failed to send daily summary' },
      { status: 500 }
    );
  }
}

type LeaveForList = {
  type: string;
  customTypeName: string | null;
  teacher: { title: string; firstName: string; lastName: string };
  leaveDays: { halfDayPeriod: string | null }[];
};

function formatLeaveList(leaves: LeaveForList[]): string {
  let text = '';
  leaves.slice(0, MAX_NAMES_PER_GROUP).forEach((leave, idx) => {
    const period = leave.leaveDays[0]?.halfDayPeriod;
    const periodLabel =
      period === 'morning' ? ' (ครึ่งเช้า)' : period === 'afternoon' ? ' (ครึ่งบ่าย)' : '';
    const typeLabel =
      leave.type === 'other' && leave.customTypeName
        ? leave.customTypeName
        : typeMap[leave.type] || leave.type;

    text += `${idx + 1}. ${leave.teacher.title}${leave.teacher.firstName} ${leave.teacher.lastName} - ${typeLabel}${periodLabel}\n`;
  });

  if (leaves.length > MAX_NAMES_PER_GROUP) {
    text += `...และอีก ${leaves.length - MAX_NAMES_PER_GROUP} คน\n`;
  }
  return text;
}

function formatThaiDate(date: Date): string {
  // date เป็น UTC midnight ของวันไทย จึงเลื่อนให้ format ตรงวันไม่ว่า server อยู่ timezone ไหน
  const local = new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return format(local, 'EEEE d MMMM yyyy', { locale: th }).replace(
    /\d{4}/,
    (year) => String(parseInt(year) + 543)
  );
}
