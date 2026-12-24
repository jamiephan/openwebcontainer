import django
from django.contrib import messages
from django.db.models import Sum
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_POST

from .forms import ExpenseForm
from .models import Expense


def index(request):
    form = ExpenseForm(request.POST or None)
    if form.is_valid():
        expense = form.save()
        messages.success(request, f'Added {expense}.')
        return redirect('expenses:index')

    category = request.GET.get('category', '')
    expenses = Expense.objects.all()
    if category in Expense.Category:
        expenses = expenses.filter(category=category)
    return render(request, 'expenses/index.html', {
        'form': form,
        'expenses': expenses,
        'total': expenses.aggregate(total=Sum('amount', default=0))['total'],
        'categories': [('', 'All'), *Expense.Category.choices],
        'category': category,
        'version': django.get_version(),
    })


@require_POST
def delete(request, pk):
    expense = get_object_or_404(Expense, pk=pk)
    expense.delete()
    messages.success(request, f'Deleted {expense}.')
    return redirect('expenses:index')
