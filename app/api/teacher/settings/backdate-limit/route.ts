import { NextRequest, NextResponse } from 'next/server';
import { getTeacherSession } from '@/lib/getSession';
import { prisma } from '@/lib/prisma';
import { DEFAULT_BACKDATE_LIMIT_DAYS, THAILAND_TIMEZONE } from '@/lib/constants';

export async function GET(request: NextRequest) {
  try {
    const session = await getTeacherSession();
    if (!session.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const settings = await prisma.settings.findUnique({
      where: { id: 'singleton' },
    });

    const backdateLimitDays = settings?.backdateLimitDays || DEFAULT_BACKDATE_LIMIT_DAYS;
    const systemStartDate = settings?.systemStartDate || new Date('2026-09-07');

    // นับ "วันนี้" ตามเวลาไทย แล้วเก็บเป็นเที่ยงคืน UTC ให้ตรงกับคอลัมน์ @db.Date
    // (server บน Vercel เป็น UTC: ถ้าใช้ setHours ตรงๆ ช่วง 00:00-07:00 น. จะได้วันของเมื่อวาน)
    const nowThailand = new Date(new Date().toLocaleString('en-US', { timeZone: THAILAND_TIMEZONE }));
    const earliestDate = new Date(
      Date.UTC(nowThailand.getFullYear(), nowThailand.getMonth(), nowThailand.getDate() - backdateLimitDays)
    );

    // Use the later of the two
    const effectiveEarliestDate = earliestDate > systemStartDate ? earliestDate : systemStartDate;

    return NextResponse.json({
      backdateLimitDays,
      systemStartDate: systemStartDate.toISOString().slice(0, 10),
      // ส่งเป็น "YYYY-MM-DD" ไม่ใช่ ISO timestamp: client ต้องแปลงเป็นเที่ยงคืนเวลาท้องถิ่น
      // ถ้าส่ง ISO (เที่ยงคืน UTC = 07:00 น. ไทย) ปฏิทินจะปิดวันแรกที่ยื่นได้ไปด้วย
      earliestDate: effectiveEarliestDate.toISOString().slice(0, 10),
    });
  } catch (error) {
    console.error('Get backdate limit error:', error);
    return NextResponse.json(
      { error: 'เกิดข้อผิดพลาด' },
      { status: 500 }
    );
  }
}
