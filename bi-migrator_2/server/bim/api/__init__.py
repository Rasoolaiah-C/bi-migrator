from fastapi import APIRouter

from . import assistant, data_sources, extensions, jobs, migration_tests, projects, system

router = APIRouter()
for module in (system, projects, data_sources, jobs, migration_tests, extensions, assistant):
    router.include_router(module.router)
