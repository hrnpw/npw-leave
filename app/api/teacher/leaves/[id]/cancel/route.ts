import { NextRequest, NextResponse } from 'next/server';
import { getTeacherSession } from '@/lib/getSession';
import { prisma } from '@/lib/prisma';
import { deleteFromR2 } from '@/lib/r2/upload';
import {
  checkTransition,
  TEACHER_CANCELLABLE_STATUSES,
  type LeaveStatus,
} from '@/lib/leaveWorkflow';
import { sendTelegramMessage, retryWithBackoff } from '@/lib/telegram/notify';
import { formatThaiDateShort } from '@/lib/thaiDate';
import { LEAVE_TYPE_LABELS, type LeaveType } from '@/types/leave';

const STATUS_BEFORE_LABELS: Record<string, string> = {
  pending: 'รอตรวจสอบ',
  reviewed: 'ตรวจแล้ว รอ ผอ. อนุมัติ',
};

async function notifyLeaveCancelled(
  leaveId: string,
  leave: {
    leaveNo: string;
    status: string;
    type: string;
    customTypeName: string | null;
    startDate: Date;
    endDate: Date;
    daysWorking: number;
    teacher: { title: string | null; firstName: string; lastName: string };
  }
) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return;

  try {
    const typeLabel =
      leave.type === 'other' && leave.customTypeName
        ? leave.customTypeName
        : LEAVE_TYPE_LABELS[leave.type as LeaveType] ?? leave.type;

    let message = `<b>🚫 ครูยกเลิกใบลา</b>\n\n`;
    message += `เลขที่: <b>${leave.leaveNo}</b>\n`;
    message += `ครู: ${leave.teacher.title ?? ''}${leave.teacher.firstName} ${leave.teacher.lastName}\n`;
    message += `ประเภท: ${typeLabel}\n`;
    message += `จำนวน: ${leave.daysWorking} วันทำการ\n`;
    message += `ช่วงเวลา: ${formatThaiDateShort(leave.startDate)} - ${formatThaiDateShort(leave.endDate)}\n`;
    message += `สถานะก่อนยกเลิก: ${STATUS_BEFORE_LABELS[leave.status] ?? leave.status}`;

    const result = await retryWithBackoff(() => sendTelegramMessage(message), 3, [1000, 3000, 5000]);

    if (!result.success) {
      const type = 'leave_cancelled';
      await prisma.notificationQueue.create({
        data: {
          type: 'telegram',
          status: 'failed',
          payload: { leaveId, message, type },
          lastError: result.error,
          idempotencyKey: `${type}-${leaveId}`,
        },
      });
    }
  } catch (error) {
    console.error('Failed to send cancel notification:', error);
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getTeacherSession();
    if (!session.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const leaveId = id;

    // Get leave and verify ownership
    const leave = await prisma.leave.findUnique({
      where: { id: leaveId },
      select: {
        teacherId: true,
        status: true,
        teacherSignatureUrl: true,
        leaveNo: true,
        type: true,
        customTypeName: true,
        startDate: true,
        endDate: true,
        daysWorking: true,
        teacher: { select: { title: true, firstName: true, lastName: true } },
        attachments: {
          select: { blobUrl: true },
        },
      },
    });

    if (!leave) {
      return NextResponse.json({ error: 'ไม่พบใบลา' }, { status: 404 });
    }

    if (leave.teacherId !== session.id) {
      return NextResponse.json({ error: 'ไม่มีสิทธิ์' }, { status: 403 });
    }

    // ยกเลิกได้เฉพาะใบที่ยังไม่อนุมัติ (pending / reviewed)
    const check = checkTransition('cancel', leave.status as LeaveStatus);
    if (!check.ok) {
      return NextResponse.json({ error: check.error }, { status: 400 });
    }

    // เงื่อนไขสถานะใน where กันกรณี ผอ. อนุมัติพร้อมกันระหว่างที่ครูกดยกเลิก
    const updated = await prisma.leave.updateMany({
      where: { id: leaveId, status: { in: [...TEACHER_CANCELLABLE_STATUSES] } },
      data: { status: 'cancelled' },
    });
    if (updated.count === 0) {
      return NextResponse.json(
        { error: 'สถานะใบลาเปลี่ยนไปแล้ว กรุณารีเฟรชหน้า' },
        { status: 409 }
      );
    }

    // แจ้ง HR ทาง Telegram (ล้มเหลวก็ไม่กระทบการยกเลิก — เก็บลงคิวให้กดส่งซ้ำได้)
    await notifyLeaveCancelled(leaveId, leave);

    // Delete signature from R2 (if exists)
    if (leave.teacherSignatureUrl) {
      try {
        await deleteFromR2(leave.teacherSignatureUrl);
      } catch (error) {
        console.error('Failed to delete signature from R2:', error);
        // Don't fail the cancellation if R2 delete fails
      }
    }

    // Delete attachments from R2
    for (const att of leave.attachments) {
      try {
        await deleteFromR2(att.blobUrl);
      } catch (error) {
        console.error('Failed to delete attachment from R2:', att.blobUrl, error);
        // Don't fail the cancellation if R2 delete fails
      }
    }

    return NextResponse.json({
      success: true,
      message: 'ยกเลิกใบลาสำเร็จ',
    });
  } catch (error) {
    console.error('Cancel leave error:', error);
    return NextResponse.json(
      { error: 'เกิดข้อผิดพลาดในการยกเลิกใบลา' },
      { status: 500 }
    );
  }
}
