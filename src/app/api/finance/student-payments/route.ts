import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { logActivity } from '@/lib/activity-logger';
import { getBranchFilter, getBranchIdForNewRecord } from '@/lib/branch-filter';

// GET /api/finance/student-payments
export async function GET(request: NextRequest) {
  try {
    await requireAuth();
    const { searchParams } = new URL(request.url);
    const studentId = searchParams.get('studentId');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    const search = searchParams.get('search')?.trim();

    const branchFilter = await getBranchFilter();
    const where: any = { ...branchFilter };
    if (studentId) where.studentId = studentId;
    if (startDate && endDate) {
      where.paymentDate = { gte: new Date(startDate), lte: new Date(endDate) };
    }
    // بحث برقم الوصل أو اسم الطالب أو رقم الطالب (SQLite: لا يدعم mode: 'insensitive')
    if (search) {
      where.OR = [
        { receiptNumber: { contains: search } },
        { student: { name: { contains: search } } },
        { student: { studentNumber: { contains: search } } },
      ];
    }

    const payments = await db.studentPayment.findMany({
      where,
      include: { student: { include: { department: true, specialization: true } } },
      orderBy: { paymentDate: 'desc' },
    });

    // الإجمالي يستبعد الوصولات المشطوبة
    const total = payments.filter(p => !p.isCancelled).reduce((sum, p) => sum + p.amount, 0);

    return NextResponse.json({ payments, total });
  } catch (error: any) {
    if (error.message === 'UNAUTHORIZED') {
      return NextResponse.json({ error: 'غير مصرح' }, { status: 401 });
    }
    console.error('GET /api/finance/student-payments error:', error);
    return NextResponse.json({ error: 'حدث خطأ' }, { status: 500 });
  }
}

// POST /api/finance/student-payments
export async function POST(request: NextRequest) {
  try {
    const user = await requireAuth();

    const body = await request.json();

    // Generate receipt number
    const setting = await db.setting.findUnique({ where: { key: 'receipt_counter' } });
    let counter = setting ? parseInt(setting.value) : 2000;
    counter++;
    await db.setting.upsert({
      where: { key: 'receipt_counter' },
      update: { value: String(counter) },
      create: { key: 'receipt_counter', value: String(counter) },
    });
    // Capture branch ID once (outside transaction — cookies() can't be awaited in tx)
    const newBranchId = await getBranchIdForNewRecord();

    // Get branch receipt prefix (e.g., X, Y, Z) — if no branch, use 'W' (default)
    let receiptPrefix = 'W';
    if (newBranchId) {
      const branch = await db.branch.findUnique({ where: { id: newBranchId }, select: { receiptPrefix: true } });
      if (branch?.receiptPrefix) receiptPrefix = branch.receiptPrefix;
    }
    const receiptNumber = receiptPrefix + '-' + counter;

    const amount = parseFloat(body.amount);
    if (isNaN(amount) || amount <= 0) {
      return NextResponse.json({ error: 'المبلغ غير صالح' }, { status: 400 });
    }

    // كشف التكرار: نفس الطالب + المبلغ + نوع الدفع خلال آخر 60 ثانية
    const recentDup = await db.studentPayment.findFirst({
      where: {
        studentId: body.studentId,
        amount,
        paymentType: body.paymentType || 'installment',
        createdAt: { gte: new Date(Date.now() - 60_000) },
      },
    });
    if (recentDup) {
      return NextResponse.json(
        { error: 'تم تسجيل دفعة بنفس البيانات لهذا الطالب للتو — تفادياً للتكرار' },
        { status: 409 }
      );
    }

    // Use transaction for payment + installment update
    const payment = await db.$transaction(async (tx) => {
      const newPayment = await tx.studentPayment.create({
        data: {
          receiptNumber,
          studentId: body.studentId,
          amount,
          paymentType: body.paymentType || 'installment',
          paymentLabel: body.paymentLabel || null,
          paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
          paymentMethod: body.paymentMethod || 'cash',
          installmentId: body.installmentId || null,
          notes: body.notes || null,
          branchId: newBranchId,
          receivedBy: user.id,
          receivedByName: user.name,
        },
        include: { student: true },
      });

      // Update installment status if installmentId is provided
      if (body.installmentId) {
        const installment = await tx.installmentPlan.findUnique({
          where: { id: body.installmentId },
        });

        if (installment) {
          const newPaidAmount = installment.paidAmount + amount;
          let newStatus = 'pending';
          if (newPaidAmount >= installment.expectedAmount) {
            newStatus = 'paid';
          } else if (newPaidAmount > 0) {
            newStatus = 'partial';
          }

          await tx.installmentPlan.update({
            where: { id: body.installmentId },
            data: {
              paidAmount: newPaidAmount,
              paidDate: new Date(),
              status: newStatus,
            },
          });
        }
      }

      return newPayment;
    });

    // تسجيل العملية في سجل التغييرات
    await logActivity({
      userId: user.id,
      userName: user.name,
      action: 'create',
      module: 'finance',
      description: `تسجيل وصل قسط للطالب ${payment.student?.name || ''} - ${payment.amount} دج (رقم الوصل: ${payment.receiptNumber})`,
      targetType: 'student_payment',
      targetId: payment.id,
      details: { receiptNumber: payment.receiptNumber, amount: payment.amount, studentId: payment.studentId, paymentType: payment.paymentType, paymentLabel: payment.paymentLabel },
    });

    return NextResponse.json({ payment }, { status: 201 });
  } catch (error: any) {
    if (error.message === 'UNAUTHORIZED') {
      return NextResponse.json({ error: 'غير مصرح' }, { status: 401 });
    }
    console.error('POST /api/finance/student-payments error:', error);
    return NextResponse.json({ error: 'حدث خطأ' }, { status: 500 });
  }
}
